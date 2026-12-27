// On the Windows Subsystem for Linux (our own system there) AI tools stay refused: no key or sign-in is put there.
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { createConnections } from '../src/connections/connections.ts';
import { writeSelection } from '../src/connections/selection.ts';
import { createEngine } from '../src/engine/engine.ts';
import { WINDOWS_PROGRAM, windowsSign, wslSystem } from '../src/engine/sandbox-linux.ts';
import { createPaperclip } from '../src/paperclip/paperclip.ts';
import { createServer } from '../src/server/server.ts';
import { openStore } from '../src/store/store.ts';
import { tempDir } from './helpers.ts';

const SENTENCE = 'AI tools do not work on Windows yet.';

test('on Windows no AI tool is chosen, given a key, installed, signed in or run', async (t) => {
  const dataDir = tempDir(t);
  const connections = createConnections({ dataDir, home: dataDir, path: '', wsl: true });
  const list = await connections.list();
  for (const tool of list.tools.filter((tool) => tool.id !== 'demo')) {
    assert.deepEqual([tool.signIn, tool.detail], ['unsupported', SENTENCE], tool.id);
  }
  assert.ok(list.providers.every((provider) => !provider.hasKey));
  const refused = { status: 409, message: SENTENCE };
  await assert.rejects(connections.select({ tool: 'claude', auth: 'own', provider: null, model: null }), refused);
  await assert.rejects(connections.saveKey('anthropic', 'sk-0123456789'), refused);
  await assert.rejects(connections.install('claude'), refused);
  await assert.rejects(connections.signIn('claude'), refused);

  // A choice that is already in the data folder runs nothing either.
  writeSelection(dataDir, { tool: 'claude', auth: 'own', provider: null, model: null });
  const input = { run: { title: 'a', description: 'b', feedback: null }, worktreePath: dataDir, diff: '' } as never;
  const worker = connections.worker().pin();
  const signal = AbortSignal.timeout(10_000);
  assert.equal((await worker.build(input, signal)).log, SENTENCE);
  assert.equal((await worker.review(input, signal)).output, SENTENCE);
});

test('on Windows Paperclip is not turned on', (t) => {
  const paperclip = createPaperclip({ dataDir: tempDir(t), engine: { subscribe: () => () => {} } as never, store: {} as never, wsl: true });
  assert.throws(() => paperclip.on(), { status: 409, message: 'Paperclip does not work on Windows yet.' });
});

test('where runs are closed, the service itself makes, retries and starts none', async (t) => {
  const dataDir = tempDir(t);
  const closed = 'runs are not available on Windows yet';
  const store = openStore(join(dataDir, 'factory.db'));
  t.after(() => store.close());
  // A run that was queued before, as in a data folder from a test build.
  const queued = store.createRun({ title: 'a', description: 'b' }, new Date().toISOString());
  const config = { repoPath: dataDir, baseBranch: 'main', checks: [], protectedPaths: [], maxAttempts: 1, maxActiveRuns: 1, stageTimeoutMs: 1000 };
  const worker = { pin: () => assert.fail('a stage was started') };
  const engine = createEngine({ store, config, worker, dataDir, closed });
  const server = createServer({ engine, store, config, connections: {} as never, paperclip: {} as never, webDir: dataDir, token: 'x'.repeat(64) });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const post = async (path: string, body: object) => {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
    const reply = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${'x'.repeat(64)}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return [reply.status, ((await reply.json()) as { error?: string }).error];
  };
  assert.deepEqual(await post('/api/runs', { title: 'a', description: 'b' }), [409, closed]);
  assert.deepEqual(await post(`/api/runs/${queued.id}/actions`, { type: 'retry' }), [409, closed]);
  assert.throws(() => engine.createRun({ title: 'a', description: 'b' }), { message: closed });
  assert.equal(store.listRuns().length, 1);
  assert.equal(store.getRun(queued.id)!.state, 'QUEUED');
  assert.equal((await post(`/api/runs/${queued.id}/actions`, { type: 'cancel' }))[0], 200);
});

test('any one sign of WSL or of our Windows program counts, also with a kernel of another name', () => {
  const kernel = '6.6.87-custom';
  const none = () => false;
  assert.equal(windowsSign(kernel, none, {}), false);
  assert.equal(windowsSign('5.15.0-microsoft-standard-WSL2', none, {}), true);
  for (const sign of ['/proc/sys/fs/binfmt_misc/WSLInterop', '/run/WSL', WINDOWS_PROGRAM]) {
    assert.equal(windowsSign(kernel, (path) => path === sign, {}), true, sign);
    assert.equal(wslSystem(kernel, (path) => path === sign), true, sign);
  }
  for (const env of [{ FACTORY_TEST_RUNS: '0' }, { FACTORY_TEST_RUNS: '' }, { FACTORY_SOCKET: '/home/factory/run/service.sock' }]) {
    assert.equal(windowsSign(kernel, none, env), true, JSON.stringify(env));
  }
});
