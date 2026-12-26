// From task to run and back. Nothing read here can do more than ask for a run.
import { setTimeout as sleep } from 'node:timers/promises';
import { TERMINAL_STATES } from '../contract.ts';
import type { Engine, Run, RunState, Store } from '../contract.ts';
import { id, ok, type Api } from './api.ts';
import type { Saved } from './state.ts';

const HANDOVER_MS = 10_000;
const STILL_RUNNING = ['queued', 'running', 'scheduled_retry'];
/** At start-up these are left alone: over, or not to be started yet. Paperclip never calls for a backlog task. */
const NOT_WAITING = ['done', 'cancelled', 'backlog', 'blocked'];
/** The most tasks one request lists. */
const PAGE = 1000;
const TITLE_LIMIT = 200;
const DESCRIPTION_LIMIT = 20_000;
const LABEL_LIMIT = 100;
/** Every comment about a run starts like this. */
const OURS = 'Factory: ';

const STATUS: Record<RunState, string> = {
  QUEUED: 'in_progress',
  BUILDING: 'in_progress',
  CHECKING: 'in_progress',
  REVIEWING: 'in_progress',
  PUBLISHING: 'in_progress',
  AWAITING_APPROVAL: 'in_review',
  NEEDS_ATTENTION: 'in_review',
  DONE: 'done',
  CANCELLED: 'cancelled',
};

/** Fixed sentences only: a run's reason can hold paths and tool output, so it is never sent. */
function comment(state: RunState): string {
  if (state === 'AWAITING_APPROVAL') return 'Factory: ready for your approval. Approve it in Hyperfactory.';
  if (state === 'NEEDS_ATTENTION') return 'Factory: this run needs your attention in Hyperfactory.';
  if (state === 'DONE') return 'Factory: done.';
  if (state === 'CANCELLED') return 'Factory: cancelled.';
  return 'Factory: working on it.';
}

/** One connection to a running Paperclip. `signal` ends it. */
export interface Link {
  api: Api;
  companyId: string;
  agentId: string;
  signal: AbortSignal;
}

export function createTasks({ engine, store, saved, save, handoverMs = HANDOVER_MS }: {
  engine: Engine;
  store: Store;
  saved: Saved;
  save(): void;
  handoverMs?: number;
}) {
  /** One task at a time: everything that is written to Paperclip waits its turn here. */
  let turn: Promise<void> = Promise.resolve();
  let syncWaiting = false;
  /** Failed writes already logged: they are tried again at every change, and said once. */
  const logged = new Set<string>();

  /** A link that has ended is the reason for whatever failed on it. */
  const report = (link: Link) => (error: unknown) => {
    if (!link.signal.aborted) console.error('factory paperclip:', error instanceof Error ? error.message : error);
  };

  function queue(link: Link, job: () => Promise<void>): void {
    turn = turn.then(job).catch(report(link));
  }

  async function task(link: Link, id: string): Promise<any> {
    const reply = await link.api('GET', `/issues/${id}`);
    return reply.status === 404 ? null : ok(reply, 'reading a task');
  }

  /** Handing over during a call blocks the task for later, so Paperclip's own run has to end first. */
  async function ended(link: Link, path: string, over: (body: any) => boolean): Promise<void> {
    const end = Date.now() + handoverMs;
    while (Date.now() < end) {
      const reply = await link.api('GET', path).catch(() => null);
      if (reply && (reply.status === 404 || (reply.status === 200 && over(reply.body)))) return;
      await sleep(200, undefined, { signal: link.signal });
    }
  }

  const running = (run: { status?: string } | null) => STILL_RUNNING.includes(run?.status ?? '');

  const finished = (link: Link, paperclipRun: string) => ended(link, `/heartbeat-runs/${paperclipRun}`, (run) => !running(run));

  /** With the status for the run's state: a task given to the agent again must not stay as that left it. */
  async function handOver(link: Link, taskId: string, also?: Record<string, string>): Promise<void> {
    if ((await task(link, taskId))?.assigneeAgentId !== link.agentId) return;
    const run = store.listRuns().find((r) => r.source?.taskId === taskId);
    const change = { assigneeAgentId: null, assigneeUserId: 'local-board', ...(also ?? (run && { status: STATUS[run.state] })) };
    ok(await link.api('PATCH', `/issues/${taskId}`, change), 'handing a task over');
  }

  /** The newest of our comments on a task; null: the task is gone. */
  async function lastSaid(link: Link, path: string): Promise<string | null | undefined> {
    const reply = await link.api('GET', `${path}/comments?order=desc`);
    if (reply.status === 404) return null;
    const comments = ok(reply, 'reading comments') as { body?: unknown }[];
    return comments.map((c) => String(c.body)).find((body) => body.startsWith(OURS));
  }

  async function tell(link: Link, run: Run): Promise<void> {
    const text = comment(run.state);
    if (!run.source || saved.told[run.id] === text) return;
    const status = STATUS[run.state];
    const path = `/issues/${run.source.taskId}`;
    // A stop can fall between Paperclip's write and ours: what the task already says is not said again.
    const said = await lastSaid(link, path);
    if (said !== null) {
      const change = said !== text ? { status, comment: text }
        : (await task(link, run.source.taskId))?.status !== status ? { status }
        : null;
      if (change) {
        const reply = await link.api('PATCH', path, change);
        if (reply.status !== 404) ok(reply, 'writing a task'); // 404: the task was deleted
      }
    }
    saved.told[run.id] = text;
    save();
  }

  /** A task that may ask for a run. `settled` waits for Paperclip to be done with what it is doing on it. */
  async function called(link: Link, taskId: string, settled: () => Promise<void>): Promise<void> {
    const issue = await task(link, taskId);
    if (issue?.assigneeAgentId !== link.agentId || link.signal.aborted) return;
    const issueId = id(issue.id, 'a task');
    const latest = store.listRuns().find((run) => run.source?.taskId === issueId);
    const over = latest !== undefined && TERMINAL_STATES.includes(latest.state);
    if (over && saved.told[latest.id] !== comment(latest.state)) {
      await settled();
      return tell(link, latest);
    }
    if (!latest || over) {
      const title = String(issue.title ?? '').trim().slice(0, TITLE_LIMIT).toWellFormed();
      const description = String(issue.description ?? '').toWellFormed();
      const wrong = !title ? 'the title is empty'
        : description.length > DESCRIPTION_LIMIT ? `the description is longer than ${DESCRIPTION_LIMIT} characters`
        : null;
      if (wrong) {
        await settled();
        return handOver(link, issueId, { status: 'in_review', comment: `${OURS}no run was started, ${wrong}.` });
      }
      const label = String(issue.identifier ?? issueId).slice(0, LABEL_LIMIT).toWellFormed();
      const source = { kind: 'paperclip' as const, taskId: issueId, label };
      engine.createRun({ title, description, source });
    }
    await settled();
    await handOver(link, issueId);
  }

  /** A stop may have fallen between an answer and its run or its hand-over: each task still with the agent counts as called. */
  async function arrive(link: Link): Promise<void> {
    const open: string[] = [];
    // All pages first: handing over takes a task off this list.
    for (let offset = 0; ; offset += PAGE) {
      const query = `assigneeAgentId=${link.agentId}&limit=${PAGE}&offset=${offset}`;
      const page = ok(await link.api('GET', `/companies/${link.companyId}/issues?${query}`), 'listing tasks') as { id?: unknown; status?: unknown }[];
      open.push(...page.filter((t) => !NOT_WAITING.includes(String(t.status))).map((t) => String(t.id)));
      if (page.length < PAGE) break;
    }
    for (const taskId of open) {
      if (link.signal.aborted) return;
      // Nobody told us Paperclip's run: wait until none of the task's is going.
      const settled = () => ended(link, `/issues/${taskId}/runs`, (runs) => !runs.some(running));
      // One task does not hold back the others.
      await Promise.resolve().then(() => called(link, id(taskId, 'a task'), settled)).catch(report(link));
    }
  }

  return {
    arrive(link: Link): void {
      queue(link, () => arrive(link));
    },

    called(link: Link, paperclipRun: string, taskId: string): void {
      queue(link, async () => {
        if (!link.signal.aborted) await called(link, taskId, () => finished(link, paperclipRun));
      });
    },

    /** Writes every run's state that Paperclip has not been told, also what failed before. */
    sync(link: Link): void {
      if (syncWaiting) return;
      syncWaiting = true;
      queue(link, async () => {
        syncWaiting = false;
        for (const run of store.listRuns().reverse()) {
          if (link.signal.aborted) return;
          const failure = `${run.id} ${comment(run.state)}`;
          // One failed write does not hold back the others.
          await tell(link, run).then(() => logged.delete(failure), (error: unknown) => {
            if (!logged.has(failure)) report(link)(error);
            logged.add(failure);
          });
        }
      });
    },

    /** Resolves when nothing is waiting its turn. */
    idle: () => turn,
  };
}
