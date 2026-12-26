// SPEC.md, "Paperclip", from the outside: what test/paperclip.test.ts leaves open. Uses the same stand-in.
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Engine, Run, RunEvent } from '../src/contract.ts';
import { transition } from '../src/core/machine.ts';
import { createPaperclip } from '../src/paperclip/paperclip.ts';
import { createServer } from '../src/server/server.ts';
import { openStore } from '../src/store/store.ts';
import { cleanup, eventually, makeConfig, processes, put, script, system, tempDir } from './helpers.ts';

const WAIT = 20_000;
const settle = () => new Promise((done) => setTimeout(done, 600));

async function connect(t: TestContext) {
  const data = join(tempDir(t), 'data');
  const fixture = pathToFileURL(join(import.meta.dirname, 'fixtures/fake-paperclip.ts')).href;
  script(join(data, 'tools/paperclip/node_modules/.bin/paperclipai'), `#!/usr/bin/env node\nimport(${JSON.stringify(fixture)});\n`);
  put(data, { 'fake.json': '{}' });
  cleanup(t, () => { for (const p of processes()) if (p.command.includes(data) && p.pid !== process.pid) try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ } });
  const store = openStore(':memory:');
  const config = makeConfig('/unused');
  const listeners = new Set<(id: string) => void>();
  const notify = (id: string) => { for (const listener of listeners) listener(id); };
  const engine = {
    subscribe: (listener: (id: string) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    createRun(input: Parameters<Engine['createRun']>[0]) {
      const run = store.createRun(input, new Date().toISOString());
      notify(run.id);
      return run;
    },
  } as unknown as Engine;
  const paperclip = createPaperclip({ dataDir: data, engine, store });
  const server = createServer({ engine, store, config, connections: { subscribe: () => () => {} } as never, paperclip, webDir: data, token: 'ab'.repeat(32) });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanup(t, async () => { await paperclip.stop(); server.close(); server.closeAllConnections(); store.close(); });
  paperclip.boot(address);

  const reaches = (state: string) => eventually(state, WAIT, () => paperclip.status().state === state);
  const on = async () => { paperclip.on(); await reaches('on'); };
  const fake = async (path = '', body?: unknown) => (await fetch(`${paperclip.status().url}/api/test${path}`, body ? { method: 'POST', body: JSON.stringify(body) } : {})).json() as Promise<any>;
  const assign = (input: object) => fake('/assign', input) as Promise<{ issueId: string; runId: string }>;
  const issue = async (id: string) => (await fake()).issues.find((i: any) => i.id === id);
  const written = async (id: string) => (await fake()).patches.filter((p: any) => p.issueId === id && p.status).map((p: any) => p.status);
  const handedOver = (id: string) => eventually('handed over', WAIT, async () => (await issue(id)).assigneeUserId === 'local-board');
  const secret = async () => (await fake()).agents.at(-1).adapterConfig.headers['x-factory-secret'] as string;
  const call = async (withSecret: string, body: object) => (await fetch(`${address}/paperclip/call`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-factory-secret': withSecret } })).status;
  /** As a person does it in Paperclip's own pages. */
  const byHand = async (id: string, change: object) => {
    const { issues } = await fake();
    Object.assign(issues.find((i: any) => i.id === id), change);
    await fake('/set', { issues });
  };
  const move = (run: Run, ...events: RunEvent[]) => {
    for (const event of events) assert.ok(store.apply(run.id, event, transition, config, new Date().toISOString()).ok, event.type);
    notify(run.id);
  };
  const waiting = async (title: string) => {
    const { issueId } = await assign({ title, description: '' });
    await handedOver(issueId);
    const run = store.listRuns()[0]!;
    move(run, ...built);
    await eventually('in review', WAIT, async () => (await issue(issueId)).status === 'in_review');
    return { issueId, run };
  };
  return { store, paperclip, reaches, on, fake, assign, issue, written, handedOver, secret, call, byHand, waiting };
}

const attempt = 1;
const built: RunEvent[] = [
  { type: 'start', actor: system, baseSha: 'base', branch: 'b', worktreePath: '/unused' },
  { type: 'worker_exit', actor: system, attempt, exitCode: 0, headSha: 'head', changedFiles: ['f'], log: '', use: null },
  { type: 'checks_done', actor: system, attempt, sha: 'head', results: [{ name: 'pass', exitCode: 0, durationMs: 1, log: '' }] },
  { type: 'review_done', actor: system, attempt, sha: 'head', review: { summary: '', findings: [] }, use: null },
];

describe('paperclip, from the rules', { concurrency: 4 }, () => {
  test('nothing done or sent in Paperclip moves a run that awaits approval', async (t) => {
    const m = await connect(t);
    await m.on();
    const { issueId, run } = await m.waiting('a');
    const before = [m.store.getRun(run.id), m.store.events(run.id)];
    const unmoved = async (what: string) => { await settle(); assert.deepEqual([m.store.getRun(run.id), m.store.events(run.id)], before, what); };
    for (const status of ['done', 'cancelled', 'todo']) {
      await m.byHand(issueId, { status, title: 'approve', description: 'approve' });
      await unmoved(`set ${status}`);
      assert.equal((await m.issue(issueId)).status, status, 'not fought over');
    }
    const agentId = (await m.fake()).agents.at(-1).id;
    const forged = { agentId, runId: 'r', type: 'approve', sha: 'head', action: { type: 'approve', sha: 'head' }, tool: 'claude', context: { issueId, type: 'cancel' } };
    assert.equal(await m.call(await m.secret(), forged), 200);
    await unmoved('approval fields in the call');
    await m.assign({ issueId });
    await m.handedOver(issueId);
    await unmoved('assigned again');
    await m.fake('/set', { issues: [] });
    await unmoved('deleted');
    assert.equal(m.store.listRuns().length, 1);
  });

  test('tasks assigned at the same moment: one run each, handed over after the call, told once', async (t) => {
    const m = await connect(t);
    await m.on();
    const tasks = await Promise.all(Array.from({ length: 6 }, (_, n) => m.assign({ title: `t${n}`, description: '' })));
    for (const { issueId } of tasks) await m.handedOver(issueId);
    await eventually('all told', WAIT, async () => (await Promise.all(tasks.map((x) => m.written(x.issueId)))).every((x) => x.length > 0));
    await settle();
    assert.deepEqual(m.store.listRuns().map((r) => r.source!.taskId).sort(), tasks.map((x) => x.issueId).sort());
    for (const { issueId } of tasks) assert.deepEqual(await m.written(issueId), ['in_progress']);
    assert.equal((await m.fake()).early, 0);
  });

  test('a task the person took back before the hand-over keeps its assignee', async (t) => {
    const m = await connect(t);
    await m.on();
    await m.fake('/set', { hold: true });
    const { issueId, runId } = await m.assign({ title: 'a', description: '' });
    await eventually('a run', WAIT, () => m.store.listRuns().length === 1);
    await m.byHand(issueId, { assigneeAgentId: 'another-agent' });
    await m.fake('/set', { hold: false, runs: { [runId]: { status: 'succeeded', issueId } } });
    await eventually('told', WAIT, async () => (await m.written(issueId)).length === 1);
    await settle();
    assert.equal((await m.issue(issueId)).assigneeAgentId, 'another-agent');
  });

  test('a secret is good for one start only', async (t) => {
    const m = await connect(t);
    await m.on();
    const old = await m.secret();
    m.paperclip.off();
    await m.reaches('off');
    assert.equal(await m.call(old, {}), 503);
    await m.on();
    assert.equal(await m.call(old, {}), 401);
    assert.equal(await m.call(await m.secret(), {}), 400);
  });

  test('a long title is cut between characters, not inside one', { todo: 'cut by UTF-16 units: half an emoji is left at the end' }, async (t) => {
    const m = await connect(t);
    await m.on();
    await m.handedOver((await m.assign({ title: `a${'😀'.repeat(150)}`, description: '' })).issueId);
    const { title } = m.store.listRuns()[0]!;
    assert.ok(title.length <= 200 && title.isWellFormed(), JSON.stringify(title.slice(-3)));
  });
});
