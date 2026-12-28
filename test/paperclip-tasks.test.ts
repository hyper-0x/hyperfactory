// The connection to a Paperclip that answers too much, without end, or what an earlier version already heard.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { transition } from '../src/core/machine.ts';
import type { Engine, RunEvent } from '../src/contract.ts';
import { api, type Reply } from '../src/paperclip/api.ts';
import type { Saved } from '../src/paperclip/state.ts';
import { createTasks } from '../src/paperclip/tasks.ts';
import { openStore } from '../src/store/store.ts';
import { cleanup, eventually, human, makeConfig, system, tempDir } from './helpers.ts';

/** The tasks' half against answers made here, with a real store. */
function world(t: TestContext, answer: (method: string, path: string, body: any) => Reply) {
  const store = openStore(join(tempDir(t), 'db.sqlite'));
  const engine = { unready: () => null, createRun: (input: any) => store.createRun(input, new Date().toISOString()) } as unknown as Engine;
  const saved: Saved = { enabled: true, companyId: 'c', agentId: 'agent', told: {} };
  const abort = new AbortController();
  const tasks = createTasks({ engine, store, saved, save() {}, handoverMs: 1000 });
  const link = {
    api: async (method: string, path: string, body?: unknown) => { abort.signal.throwIfAborted(); await sleep(1); return answer(method, path, body); },
    companyId: 'c', agentId: 'agent', signal: abort.signal,
  };
  cleanup(t, async () => { abort.abort(); await tasks.idle(); store.close(); });
  return { store, tasks, link, saved };
}
const listing = (path: string) => path.startsWith('/companies/');
const one = { id: 'real', identifier: 'HYP-1', title: 'real', status: 'todo', assigneeAgentId: 'agent' };
/** Everything about the one real task; the list is the test's. */
const about = (path: string): Reply => ({ status: 200, body: path.startsWith('/heartbeat') ? { status: 'succeeded' } : path.includes('/runs') || path.includes('/comments') ? [] : one });

for (const [what, page, most] of [
  // The page after the ten thousandth task is read, to know that there is more.
  ['that never ends', (from: number) => Array.from({ length: 1000 }, (_, n) => ({ id: String(from + n).padStart(9, '0'), status: 'done' })), 11],
  ['that repeats itself', () => Array.from({ length: 1000 }, (_, n) => ({ id: String(n).padStart(9, '0'), status: 'done' })), 2],
] as const) {
  test(`a list of tasks ${what} has an end, and a call does not wait for it`, async (t) => {
    let pages = 0;
    let before = 0; // pages read when the real task was
    const w = world(t, (_method, path) => {
      if (listing(path)) return { status: 200, body: page(pages++ * 1000) };
      before ||= pages;
      return about(path);
    });
    w.tasks.arrive(w.link);
    w.tasks.called(w.link, 'run', 'real');
    await eventually('the call has its turn', 5000, () => w.store.listRuns().length === 1);
    assert.equal(before, 1, 'the call came after the first page');
    await w.tasks.idle();
    await eventually('the end', 5000, async () => { const seen = pages; await sleep(100); return pages === seen; });
    assert.equal(pages, most);
  });
}

test('a list that fails twice keeps no call waiting', async (t) => {
  let pages = 0;
  const w = world(t, (_method, path) => (listing(path) ? (pages++, { status: 500, body: {} }) : about(path)));
  w.tasks.arrive(w.link);
  w.tasks.called(w.link, 'run', 'real');
  await eventually('the call has its turn', 5000, () => w.store.listRuns().length === 1);
  await eventually('tried once more', 5000, () => pages === 2);
});

const approved: RunEvent[] = [
  { type: 'start', actor: system, baseSha: 'base', branch: 'b', worktreePath: '/unused' },
  { type: 'worker_exit', actor: system, attempt: 1, exitCode: 0, headSha: 'head', changedFiles: ['f'], log: '', use: null },
  { type: 'checks_done', actor: system, attempt: 1, sha: 'head', results: [{ name: 'pass', exitCode: 0, durationMs: 1, log: '' }] },
  { type: 'review_done', actor: system, attempt: 1, sha: 'head', review: { summary: '', findings: [] }, use: null },
  { type: 'approve', actor: human, sha: 'head' },
];

test('an earlier "cancelled" counts as told: a finished task stays done, and a reopened one gets its run', async (t) => {
  const issues = ['finished', 'reopened'].map((id) => ({ id, identifier: id, title: id, status: id === 'finished' ? 'done' : 'todo', assigneeAgentId: id === 'finished' ? null as string | null : 'agent' }));
  const written: unknown[] = [];
  const w = world(t, (method, path, body) => {
    if (path.startsWith('/heartbeat')) return { status: 200, body: { status: 'succeeded' } };
    if (path.includes('/comments')) return { status: 200, body: [] };
    const issue = issues.find((i) => path === `/issues/${i.id}`)!;
    if (method === 'PATCH') written.push({ id: issue.id, ...body });
    return { status: 200, body: issue };
  });
  const run = (taskId: string, ...events: RunEvent[]) => {
    const made = w.store.createRun({ title: taskId, description: '', source: { kind: 'paperclip', taskId, label: taskId } }, new Date().toISOString());
    for (const event of events) assert.ok(w.store.apply(made.id, event, transition, makeConfig('/unused'), new Date().toISOString()).ok, event.type);
    return made;
  };
  // As an earlier version left it: cancelled unchecked, and told no more than that.
  const unchecked: RunEvent[] = [...approved, { type: 'failed', actor: system, attempt: 1, reason: 'x' }, { type: 'cancel', actor: human, unchecked: 'Cancelled. It could not be checked.' }];
  const old = run('finished', ...unchecked);
  const newer = run('finished', ...approved, { type: 'published', actor: system, sha: 'head', ref: 'r' });
  const other = run('reopened', ...unchecked);
  for (const [id, text] of [[old.id, 'Factory: cancelled.'], [newer.id, 'Factory: done.'], [other.id, 'Factory: cancelled.']] as const) w.saved.told[id] = text;
  w.tasks.sync(w.link);
  await w.tasks.idle();
  assert.deepEqual(written, []);
  w.tasks.called(w.link, 'run', 'reopened');
  await w.tasks.idle();
  assert.equal(w.store.listRuns().filter((r) => r.source!.taskId === 'reopened').length, 2, 'a run at the first call');
  assert.ok(written.every((change: any) => !change.comment && change.id === 'reopened'), JSON.stringify(written));
});

/** A server that answers every request with `answer`. */
async function served(t: TestContext, answer: (res: http.ServerResponse) => void) {
  const server = http.createServer((_req, res) => answer(res)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup(t, () => new Promise((done) => { server.close(done); server.closeAllConnections(); }));
  return api(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, new AbortController().signal);
}

test('an answer is measured unpacked, and one that is too large is not read', async (t) => {
  const bomb = gzipSync(Buffer.alloc(65 << 20, 32));
  const call = await served(t, (res) => res.writeHead(200, { 'content-encoding': 'gzip' }).end(bomb));
  assert.ok(bomb.length < 1 << 20);
  await assert.rejects(call('GET', '/x'), { message: 'Paperclip answered with more than 64 MB, which is not read' });
  const fine = await served(t, (res) => res.writeHead(200).end('{"a":1}'));
  assert.deepEqual(await fine('GET', '/x'), { status: 200, body: { a: 1 } });
});

test('the time limit of a request holds for its body too', async (t) => {
  const call = await served(t, (res) => { res.writeHead(200); res.write('['); });
  await assert.rejects(call('GET', '/x'), { name: 'TimeoutError' });
});
