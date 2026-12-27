// Drives runs: queue, build, checks, review and publishing, with every event recorded.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseReview } from '../core/guards.ts';
import { transition } from '../core/machine.ts';
import { ACTIVE_STATES, TERMINAL_STATES } from '../contract.ts';
import type { Actor, CheckResult, Engine, FactoryConfig, HumanAction, PinnedWorker, Run, RunEvent, Store, TransitionResult, Worker } from '../contract.ts';
import { runCheck } from './check.ts';
import { createGate } from './gate.ts';
import { canStart, checkFolder, copyCheckFolders, unseen } from './prepare.ts';
import { addCopy, assertSameProject, changedFiles, commitAll, deleteFolder, DIFF_LIMIT, diff, forgetLostCopies, hasPublished, headSha as readHead, ignored, openRepo, projectMark, publish, removeCopy, removeRunFolder, revParse, sameProject, takeBase, takeIn } from './git.ts';
import type { Repo } from './git.ts';
import { LOG_LIMIT } from './process.ts';

const SYSTEM: Actor = { kind: 'system', name: 'engine' };
/** How long an aborted stage may take to return before it is abandoned. */
const ABORT_GRACE_MS = 5000;
const REVIEW_OUTPUT_LIMIT = 1_000_000;
const REASON_LIMIT = 2000;
/** How long queued runs wait before a project that could not be read is tried again. */
const RETRY_MS = 30_000;

interface Job {
  /** The running stage's controller. */
  abort: AbortController;
}

export function createEngine(options: {
  store: Store; config: FactoryConfig; worker: Worker; dataDir: string; retryMs?: number;
  /** Set: no run is made, retried or started here, and this is why. A run can only be cancelled. */
  closed?: string | null;
}): Engine {
  const { store, config, worker, retryMs = RETRY_MS, closed = null } = options;
  /** Why nothing can be built or reviewed now, or null. */
  const unreadiness = () => closed ?? worker.unready?.() ?? null;
  const worktrees = join(resolve(options.dataDir), 'worktrees');
  const temps = join(resolve(options.dataDir), 'tmp');
  // Our own repository for the project, made once a start.
  let opened: Promise<Repo> | undefined;
  const ownRepo = (): Promise<Repo> =>
    (opened ??= openRepo(config.repoPath, options.dataDir).catch((error) => {
      opened = undefined;
      throw error;
    }));
  let halt = new AbortController();
  /** What a run works on, in our repository: see `takeIn`. */
  async function fetched(run: Run, signal: AbortSignal): Promise<void> {
    const { baseSha, branch, headSha } = run;
    if (baseSha && branch) await takeIn(await ownRepo(), { branch, baseSha, headSha }, signal);
  }
  /** The fetch that queued runs wait for. */
  let queue = new AbortController();
  const jobs = new Map<string, Job>();
  const pending = new Set<Promise<unknown>>();
  const listeners = new Set<(runId: string) => void>();
  let running = false;
  let pumping = false;
  let pumpAgain = false;
  const enter = createGate();
  /** Why queued runs cannot start, and the next try. */
  let unread: string | null = null;
  let again: NodeJS.Timeout | undefined;
  const firstQueued = () => store.listRuns().findLast((r) => r.state === 'QUEUED');

  const now = () => new Date().toISOString();

  function track(promise: Promise<unknown>): void {
    const tracked = promise.catch((error) => console.error('factory engine:', error));
    pending.add(tracked);
    void tracked.then(() => pending.delete(tracked));
  }

  function notify(runId: string): void {
    for (const listener of listeners) {
      try {
        listener(runId);
      } catch (error) {
        console.error('factory engine: listener failed:', error);
      }
    }
  }

  function apply(runId: string, event: RunEvent): TransitionResult {
    const result = store.apply(runId, event, transition, config, now());
    notify(runId);
    return result;
  }

  /**
   * The project's ref decides whether an approved run was published, and a run it was is saved as that. Until
   * `writing` was noted we have made no branch: only one at exactly the approved commit counts, and where the
   * project cannot be asked there is nothing to doubt. After it, 'unknown' when the folder is not there or is
   * another one, and it throws where git fails in the right folder.
   */
  async function lookUp(runId: string): Promise<'published' | 'absent' | 'unknown'> {
    const run = store.getRun(runId);
    if (!run?.approvedSha || !run.branch) return 'absent';
    // Older runs have no note.
    const begun = run.written !== false;
    const sha = run.approvedSha;
    try {
      if (!(await sameProject(config.repoPath, run.project))) return begun ? 'unknown' : 'absent';
      if (!(await hasPublished(config.repoPath, run.branch, sha, begun))) return 'absent';
    } catch (error) {
      if (begun) throw error;
      return 'absent';
    }
    return apply(runId, { type: 'published', actor: SYSTEM, sha, ref: `refs/heads/${run.branch}` }).ok ? 'published' : 'absent';
  }

  /** At the end of a run: whatever its stages could not delete. */
  async function cleanup(run: Run): Promise<void> {
    if (!TERMINAL_STATES.includes(run.state) || !run.worktreePath) return;
    try {
      await removeRunFolder(await ownRepo(), run.worktreePath);
      await deleteFolder(join(temps, run.id));
    } catch (error) {
      console.error('factory engine:', error);
    }
  }

  function wait(why: string | null, ms = retryMs): void {
    clearTimeout(again);
    if (why !== null) again = setTimeout(pump, ms);
    if (why === unread) return;
    unread = why;
    const run = firstQueued();
    if (run) notify(run.id);
  }

  /** Starts queued runs while there are free slots. Only one fill runs at a time. */
  function pump(): void {
    if (!running) return;
    if (pumping) {
      pumpAgain = true;
      return;
    }
    pumping = true;
    track(
      (async () => {
        try {
          do {
            pumpAgain = false;
            await fill();
          } while (pumpAgain);
        } finally {
          pumping = false;
        }
      })(),
    );
  }

  async function fill(): Promise<void> {
    while (running && store.listRuns().some((r) => r.state === 'QUEUED')) {
      const unready = unreadiness();
      // Asking costs nothing, so it is soon asked again: a person has just been told what to choose.
      if (unready) return wait(`Queued runs wait: ${unready}`, Math.min(retryMs, 2000));
      queue = new AbortController();
      const wanted = AbortSignal.any([halt.signal, queue.signal]);
      let project: string | null = null;
      // A fetch that fails is made again by the run's first stage, which then says why.
      let baseSha: string;
      try {
        // Without it a run could not be told from one of a copy, so none starts.
        project = await projectMark(config.repoPath);
        if (!project) throw new Error('the git folder of the project cannot be told apart');
        baseSha = await takeBase(await ownRepo(), config.baseBranch, wanted).catch(() =>
          revParse(config.repoPath, `refs/heads/${config.baseBranch}`),
        );
      } catch (error) {
        const what = !existsSync(config.repoPath) ? 'the folder of the project is not there'
          : !project ? 'git cannot say which git folder the project has'
          : `the base branch "${config.baseBranch}" of the project cannot be read`;
        const why = `Queued runs wait, because ${what}; the factory tries again by itself.`;
        // Said once, not at every try.
        if (why !== unread) console.error('factory engine:', error);
        if (running) wait(why);
        return;
      }
      if (running) wait(null);
      // No await from here to apply, so the slot count cannot go stale.
      const runs = store.listRuns();
      if (!running || runs.filter((r) => ACTIVE_STATES.includes(r.state)).length >= config.maxActiveRuns) return;
      const next = runs.findLast((r) => r.state === 'QUEUED');
      if (!next) return;
      const started = apply(next.id, {
        type: 'start',
        actor: SYSTEM,
        baseSha,
        branch: `factory/${next.id}`,
        worktreePath: join(worktrees, next.id),
        project,
      });
      if (!started.ok) return;
      drive(next.id);
    }
  }

  /** Runs stages one after another for as long as the run's state asks for one. */
  function drive(runId: string): void {
    if (!running || jobs.has(runId)) return;
    const job: Job = { abort: new AbortController() };
    jobs.set(runId, job);
    track(
      (async () => {
        await null;
        try {
          while (running) {
            const run = store.getRun(runId);
            if (!run || !ACTIVE_STATES.includes(run.state)) break;
            if (!(await step(job, run))) break;
            pump(); // the stage may have freed a slot
          }
        } finally {
          jobs.delete(runId);
          const run = store.getRun(runId);
          if (run) await cleanup(run);
          pump();
        }
      })(),
    );
  }

  /** Runs one stage and sends at most one event. False: stop driving. */
  async function step(job: Job, run: Run): Promise<boolean> {
    const controller = (job.abort = new AbortController());
    const { signal } = controller;
    let timer: NodeJS.Timeout | undefined;
    const done = new AbortController();
    let event: RunEvent | undefined;
    let failure: string | undefined;
    try {
      // Said once, not found out by one build after the other.
      const unready = run.state === 'BUILDING' || run.state === 'REVIEWING' ? worker.unready?.() : null;
      if (unready) throw new Error(unready);
      // The one place for every stage: checks and check folders read the project's folder, publishing writes to it.
      await assertSameProject(config.repoPath, run.project);
      // Before the stage's time starts: it has its own, much longer.
      await fetched(run, signal);
      // Taken once: what is waited for is what runs.
      const pinned = run.state === 'BUILDING' || run.state === 'REVIEWING' ? worker.pin() : undefined;
      const commands = run.state === 'CHECKING' || pinned?.runsCommands;
      const kind = pinned?.usesKey ? (commands ? 'alone' : 'key') : commands ? 'commands' : undefined;
      const leave = kind && (await enter(kind, signal));
      // Waiting does not count in the stage's time.
      timer = setTimeout(() => controller.abort('timeout'), config.stageTimeoutMs);
      const abandoned = new Promise<never>((_, reject) => {
        signal.addEventListener(
          'abort',
          () => void sleep(ABORT_GRACE_MS, undefined, { signal: done.signal }).then(() => reject(new Error('stage did not stop')), () => {}),
          { once: true },
        );
      });
      // Given back when the stage has really ended, also one that was abandoned: its agent may still be running.
      event = await Promise.race([stage(run, pinned, signal).finally(() => leave?.()), abandoned]);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(timer);
      done.abort();
    }
    // Cancelled or stopping: the result is void. A restart marks the run.
    if (!running || signal.reason === 'cancel' || signal.reason === 'stop') return false;
    if (signal.aborted) failure = `${run.state.toLowerCase()} timed out after ${config.stageTimeoutMs} ms`;
    if (failure !== undefined || !event) {
      // git may have made the branch before it failed or was stopped.
      if (run.state === 'PUBLISHING' && (await lookUp(run.id).catch(() => undefined)) === 'published') return true;
      event = { type: 'failed', actor: SYSTEM, attempt: run.attempt, reason: failure ?? 'stage gave no result' };
    }
    try {
      return apply(run.id, event).ok;
    } catch (error) {
      console.error(`factory engine: could not save ${event.type}:`, error);
      const reason = `could not save ${event.type}: ${error instanceof Error ? error.message : String(error)}`;
      // If this fails too, the next start marks the run.
      try {
        return apply(run.id, { type: 'failed', actor: SYSTEM, attempt: run.attempt, reason }).ok;
      } catch (again) {
        console.error(`factory engine: could not save that either:`, again);
        return false;
      }
    }
  }

  /** What no check may read: the project and, for a linked worktree, the checkout whose git folder it shares. */
  const hidden = async () => {
    const { common } = await ownRepo();
    return [config.repoPath, basename(common) === '.git' ? dirname(common) : common];
  };

  /** Fails, before a build is spent, where the checks could not run at all. */
  async function assertChecksCanRun(run: Run, signal: AbortSignal): Promise<void> {
    const repo = await ownRepo();
    const folders = config.checkFolders ?? [];
    for (const folder of folders) checkFolder(config.repoPath, folder);
    if (folders.length) {
      // A copy of the base of its own: the build's copy stays as the commit left it.
      const base = await addCopy(repo, run.worktreePath!, { sha: run.baseSha! }, signal);
      try {
        for (const folder of folders) {
          if (!(await ignored(repo, base, folder, signal))) {
            throw new Error(`the check folder ${folder} is not ignored by git in the version this run started from: add it to .gitignore, commit that on the branch "${config.baseBranch}", then start a new run`);
          }
        }
        // Once, before the first build: whether they can be copied at all.
        if (!run.headSha) await copyCheckFolders(config.repoPath, folders, base, signal, await hidden());
      } finally {
        await removeCopy(repo, base);
      }
    }
    for (const { command } of config.checks) {
      const program = command[0]!;
      if (await canStart(config.repoPath, run.baseSha!, program, folders, repo.git)) continue;
      const script = program.includes('/') && !isAbsolute(program);
      throw new Error(
        `the check "${command.join(' ')}" cannot start: ` +
          (unseen(config.repoPath, program) ?? `there is no program ${program}` +
            (script ? `; it must be an executable file in the base branch "${config.baseBranch}": commit it there, then start a new run` : '')),
      );
    }
  }

  async function stage(run: Run, pinned: PinnedWorker | undefined, signal: AbortSignal): Promise<RunEvent> {
    const { state, attempt, baseSha, branch, worktreePath } = run;
    if (!baseSha || !branch || !worktreePath) throw new Error('run has no worktree');

    const repo = await ownRepo();
    if (state === 'PUBLISHING') {
      const sha = run.approvedSha;
      if (!sha) throw new Error('run has no approved commit');
      const writing = () => {
        const saved = apply(run.id, { type: 'writing', actor: SYSTEM });
        if (!saved.ok) throw new Error(saved.reason);
      };
      await publish(repo, { branch, baseSha, sha, project: run.project, writing }, signal);
      return { type: 'published', actor: SYSTEM, sha, ref: `refs/heads/${branch}` };
    }

    if (state === 'BUILDING') {
      const copy = await addCopy(repo, worktreePath, { branch, baseSha }, signal);
      try {
        await assertChecksCanRun(run, signal);
        signal.throwIfAborted();
        const result = await pinned!.build({ run, worktreePath: copy }, signal);
        signal.throwIfAborted();
        await commitAll(repo, copy, `factory: ${run.title} (attempt ${attempt})`, { branch, baseSha }, signal);
        const headSha = await readHead(repo, copy, signal);
        return {
          type: 'worker_exit',
          actor: SYSTEM,
          attempt,
          exitCode: result.exitCode,
          headSha,
          changedFiles: await changedFiles(repo, baseSha, headSha, signal),
          log: result.log.slice(-LOG_LIMIT),
          use: result.use,
        };
      } finally {
        await removeCopy(repo, copy);
      }
    }

    const sha = run.headSha;
    if (!sha) throw new Error('run has no commit');

    if (state === 'CHECKING') {
      const results = await runChecks(run.id, worktreePath, sha, signal);
      signal.throwIfAborted();
      return { type: 'checks_done', actor: SYSTEM, attempt, sha, results };
    }

    const changes = await diff(repo, baseSha, sha, signal);
    if (changes.cut) throw new Error(`the change is too large to review: its diff is over ${DIFF_LIMIT} characters`);
    const copy = await addCopy(repo, worktreePath, { sha }, signal);
    try {
      signal.throwIfAborted();
      const result = await pinned!.review({ run, worktreePath: copy, diff: changes.text }, signal);
      // A review that could not run says why; it is not a reviewer's bad answer.
      if (result.exitCode !== 0) {
        throw new Error(`the review could not run: ${result.output.slice(-REASON_LIMIT).trim() || 'no output'}`);
      }
      const valid = result.output.length <= REVIEW_OUTPUT_LIMIT;
      return { type: 'review_done', actor: SYSTEM, attempt, sha, review: valid ? parseReview(result.output) : null, use: result.use };
    } finally {
      await removeCopy(repo, copy);
    }
  }

  async function runChecks(runId: string, runFolder: string, sha: string, signal: AbortSignal): Promise<CheckResult[]> {
    const results: CheckResult[] = [];
    const repo = await ownRepo();
    const runTemp = join(temps, runId);
    const closed = await hidden();
    for (const check of config.checks) {
      signal.throwIfAborted();
      // Its own copy and temporary folder: a check, or a process that outlives it, changes nothing for the next.
      const copy = await addCopy(repo, runFolder, { sha }, signal);
      let temp: string | undefined;
      try {
        mkdirSync(runTemp, { recursive: true });
        temp = mkdtempSync(join(runTemp, 'check-'));
        await copyCheckFolders(config.repoPath, config.checkFolders ?? [], copy, signal, closed);
        const startedAt = Date.now();
        const { exitCode, log } = await runCheck(check.command, { copy, temp, git: repo.git, hidden: closed }, signal);
        results.push({ name: check.name, exitCode, durationMs: Date.now() - startedAt, log });
      } finally {
        await removeCopy(repo, copy);
        if (temp) await deleteFolder(temp).catch((error) => console.error('factory engine:', error));
      }
    }
    await deleteFolder(runTemp).catch((error) => console.error('factory engine:', error));
    return results;
  }

  return {
    async start() {
      if (running) return;
      for (const run of store.listRuns()) {
        // Publishing may have reached the project without that being saved.
        if ((run.state === 'PUBLISHING' || run.state === 'NEEDS_ATTENTION') && (await lookUp(run.id).catch(() => undefined)) === 'published') continue;
        if (!ACTIVE_STATES.includes(run.state)) continue;
        apply(run.id, { type: 'failed', actor: SYSTEM, attempt: run.attempt, reason: 'interrupted by a restart' });
      }
      const runs = store.listRuns();
      running = true;
      opened = undefined;
      halt = new AbortController();
      const repo = await ownRepo();
      // Runs from before still have their branch and commits in the project only.
      for (const run of runs) if (!TERMINAL_STATES.includes(run.state) && run.headSha) track(fetched(run, halt.signal).catch((error) => console.error('factory engine:', error)));
      for (const run of runs) await cleanup(run);
      mkdirSync(worktrees, { recursive: true });
      await forgetLostCopies(repo, worktrees).catch((error) => console.error('factory: could not tidy git worktrees:', error));
      pump();
    },

    async stop() {
      running = false;
      clearTimeout(again);
      halt.abort();
      for (const job of jobs.values()) job.abort.abort('stop');
      while (pending.size) await Promise.all(pending);
    },

    createRun(input) {
      if (closed) throw new Error(closed);
      const run = store.createRun(input, now());
      notify(run.id);
      pump();
      return run;
    },

    async act(runId: string, action: HumanAction, actor: Actor) {
      const before = store.getRun(runId);
      if (!before) return { ok: false, reason: 'no such run' };
      if (closed && action.type !== 'cancel') return { ok: false, reason: closed };
      let unchecked: string | undefined;
      if (action.type === 'cancel' && actor.kind === 'human' && before.state === 'NEEDS_ATTENTION' && before.approvedSha) {
        let found;
        try {
          found = await lookUp(runId);
        } catch (error) {
          return { ok: false, reason: `Not cancelled, because the project cannot be asked whether it has the branch: ${error instanceof Error ? error.message : error}` };
        }
        if (found === 'published') {
          await cleanup(store.getRun(runId)!);
          return { ok: false, reason: 'This run was published: the project has its branch, so it is not cancelled' };
        }
        if (found === 'unknown') {
          unchecked = `Cancelled. It could not be checked whether the change had reached the project at ${config.repoPath}: ` +
            `that folder is not there, or is not the one this run started from. If it did, the branch ${before.branch} is there.`;
        }
      }
      const result = apply(runId, { ...action, actor, ...(unchecked ? { unchecked } : {}) });
      if (!result.ok) return result;
      const job = jobs.get(runId);
      if (action.type === 'cancel') job?.abort.abort('cancel');
      if (action.type === 'cancel' && !store.listRuns().some((r) => r.state === 'QUEUED')) queue.abort();
      // A running job removes the worktree itself, once its children are gone.
      if (!job && TERMINAL_STATES.includes(result.run.state)) {
        const removal = cleanup(result.run);
        track(removal);
        await removal;
      }
      if (ACTIVE_STATES.includes(result.run.state)) drive(runId);
      pump();
      return result;
    },

    async diff(runId) {
      const run = store.getRun(runId);
      if (!run?.baseSha || !run.headSha) return '';
      await fetched(run, halt.signal);
      const { text, cut } = await diff(await ownRepo(), run.baseSha, run.headSha);
      return cut ? `${text}\n[diff cut: only the first ${DIFF_LIMIT} characters are shown]` : text;
    },

    unready: unreadiness,

    waiting: () => (firstQueued() ? unread : null),

    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    async idle() {
      while (pending.size) await Promise.all(pending);
    },
  };
}
