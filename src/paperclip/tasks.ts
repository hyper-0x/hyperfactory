// From task to run and back. Nothing read here can do more than ask for a run.
import { setTimeout as sleep } from 'node:timers/promises';
import { TERMINAL_STATES } from '../contract.ts';
import type { Engine, Run, RunState, Store } from '../contract.ts';
import { id, ok, type Api } from './api.ts';
import type { Saved } from './state.ts';

const HANDOVER_MS = 10_000;
const STILL_RUNNING = ['queued', 'running', 'scheduled_retry'];
/** A closed task gets no run for one that has ended, and a parked one is never the reason for a run at start-up. */
const CLOSED = ['done', 'cancelled'];
const PARKED = ['backlog', 'blocked'];
/** The most tasks one request lists. */
const PAGE = 1000;
/** The most tasks one start-up reads of the list; what lies beyond is left alone. */
const MOST = 10_000;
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

const CANCELLED = 'Factory: cancelled.';

/** Fixed sentences only: a run's reason can hold paths and tool output, so it is never sent. */
function comment({ state, reason }: Run): string {
  if (state === 'AWAITING_APPROVAL') return 'Factory: ready for your approval. Approve it in Hyperfactory.';
  if (state === 'NEEDS_ATTENTION') return 'Factory: this run needs your attention in Hyperfactory.';
  if (state === 'DONE') return 'Factory: done.';
  // A cancelled run has a reason only when the project could not be asked whether the change had reached it.
  if (state === 'CANCELLED') return reason ? 'Factory: cancelled. It could not be checked whether the change had reached the project: see Hyperfactory.' : CANCELLED;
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
  /** Tasks of the start-up list that have not had their turn: telling their end first would leave them with the agent. */
  const arriving = new Set<string>();

  /**
   * Whether Paperclip was told of the state the run is in. An earlier version said of every cancelled run that it was
   * cancelled, and no more: saying more now would reopen a task that a later run has finished.
   */
  const knows = (run: Run) => saved.told[run.id] === comment(run) || (run.state === 'CANCELLED' && saved.told[run.id] === CANCELLED);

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
    const text = comment(run);
    if (!run.source || arriving.has(run.source.taskId) || knows(run)) return;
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
  async function called(link: Link, taskId: string, settled: () => Promise<void>, atStart = false): Promise<void> {
    const issue = await task(link, taskId);
    arriving.delete(taskId); // this is its turn
    if (issue?.assigneeAgentId !== link.agentId || link.signal.aborted) return;
    const issueId = id(issue.id, 'a task');
    const latest = store.listRuns().find((run) => run.source?.taskId === issueId);
    const over = latest !== undefined && TERMINAL_STATES.includes(latest.state);
    // An ended run's task can be left with the agent, closed: whoever calls for it, it is only handed over.
    if (over && CLOSED.includes(issue.status)) {
      await settled();
      await tell(link, latest);
      return handOver(link, issueId, {});
    }
    if (atStart && CLOSED.includes(issue.status)) return;
    if (atStart && PARKED.includes(issue.status)) {
      const text = latest && comment(latest);
      const untold = latest !== undefined && !knows(latest);
      if (!latest || (over && !untold)) return;
      await settled();
      await handOver(link, issueId, untold ? { comment: text! } : {}); // said, and the status stays the person's
      saved.told[latest.id] = text!;
      return save();
    }
    if (over && !knows(latest)) {
      await settled();
      await tell(link, latest);
      // Left with the agent, a late call of Paperclip's own would start a new run.
      return handOver(link, issueId);
    }
    if (!latest || over) {
      const title = String(issue.title ?? '').trim().slice(0, TITLE_LIMIT).toWellFormed();
      const description = String(issue.description ?? '').toWellFormed();
      const wrong = !title ? 'the title is empty'
        : description.length > DESCRIPTION_LIMIT ? `the description is longer than ${DESCRIPTION_LIMIT} characters`
        : engine.unready() ? 'no AI tool is chosen: choose one under Connections in Hyperfactory'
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

  /**
   * The tasks with the agent that are not over, a page at each turn: calls and updates come in between, also when the
   * list is slow or fails. By id, so that tasks changing under us move no page, and each page must move forward.
   */
  function list(link: Link, after = '', read = 0, found: string[] = [], again = false): void {
    queue(link, async () => {
      if (link.signal.aborted) return;
      if (!read && !again) arriving.clear();
      /** What was found has its turns; why the rest has none is said once. */
      const enough = (why?: string) => {
        if (why && !logged.has(why)) report(link)(new Error(why));
        if (why) logged.add(why);
        turnOf(link, found, 0);
      };
      let page: { id?: unknown; status?: unknown }[];
      try {
        const query = `assigneeAgentId=${link.agentId}&sortField=id&sortDir=asc&limit=${PAGE}${read ? `&afterId=${encodeURIComponent(after)}` : ''}`;
        page = ok(await link.api('GET', `/companies/${link.companyId}/issues?${query}`), 'listing tasks');
        if (!Array.isArray(page)) throw new Error('Paperclip gave no list of tasks');
      } catch (error) {
        if (again) return enough(error instanceof Error ? error.message : String(error));
        await sleep(500, undefined, { signal: link.signal });
        return list(link, after, read, found, true); // once more
      }
      for (const task of page) {
        const taskId = String(task?.id);
        if (read && taskId <= after) return enough('Paperclip listed its tasks out of order: the rest are left alone');
        if (read === MOST) return enough(`only ${MOST} tasks are looked at when Paperclip comes on: the rest are left alone`);
        read++;
        after = taskId;
        if (CLOSED.includes(String(task.status))) continue;
        found.push(taskId);
        arriving.add(taskId);
      }
      if (page.length < PAGE) return enough();
      list(link, after, read, found);
    });
  }

  /** A stop may have fallen between an answer and its run or its hand-over: each task still with the agent counts as called. */
  function turnOf(link: Link, tasks: string[], n: number): void {
    // One job each, and each queues the next when it is done: calls and updates get their turn in between.
    const taskId = tasks[n];
    if (taskId === undefined) return;
    queue(link, async () => {
      if (link.signal.aborted) return;
      // Nobody told us Paperclip's run: wait until none of the task's is going.
      const settled = () => ended(link, `/issues/${taskId}/runs`, (runs) => !runs.some(running));
      try {
        await called(link, id(taskId, 'a task'), settled, true);
        const run = store.listRuns().find((r) => r.source?.taskId === taskId);
        if (run) await tell(link, run); // what updates held back until now
      } finally {
        arriving.delete(taskId); // also when it could not be read: updates may speak of it again
        turnOf(link, tasks, n + 1); // one task does not hold back the others
      }
    });
  }

  return {
    arrive(link: Link): void {
      list(link);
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
          const failure = `${run.id} ${comment(run)}`;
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
