// The real replies of the service for hostile runs, kept in OUT for desktop/client/tests/attack.rs to read.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import test from 'node:test';
import type { Worker } from '../src/contract.ts';
import { createPaperclip } from '../src/paperclip/paperclip.ts';
import { createServer } from '../src/server/server.ts';
import { makeFactory, noConnections } from './factory.ts';
import { cleanup, makeWorker, pinned, put } from './helpers.ts';
import { signIn, token } from './serve.ts';

type F = ReturnType<typeof makeFactory>;
async function serve(t: TestContext, f: F) {
  const server = createServer({ engine: f.engine, store: f.store, config: f.config, connections: noConnections(t), paperclip: createPaperclip(f), webDir: f.root, token });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup(t, () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
/** `end`: the state the run is in by now. */
async function keep(t: TestContext, f: F, id: string, name: string, end = 'AWAITING_APPROVAL') {
  const at = await serve(t, f);
  const size: number[] = [];
  for (const [path, kind] of [[`/api/runs/${id}`, 'run'], ['/api/state', 'state']]) {
    const text = await (await fetch(at + path, { headers: signIn })).text();
    size.push(text.length);
    if (process.env.OUT) writeFileSync(`${process.env.OUT}/${name}.${kind}`, text);
  }
  t.diagnostic(`${name} sizes ${size}`);
  assert.equal(f.get(id).state, end, name);
}
const build = async ({ worktreePath }: { worktreePath: string }) => { put(worktreePath, { 'a.txt': 'x' }); return { exitCode: 0, log: '' }; };

test('L1', async (t) => { const f = makeFactory(t, { worker: makeWorker({ review: () => '{"summary":"ok \\ud800","findings":[]}' }) }); await keep(t, f, (await f.go()).id, 'L1'); });
test('L3', async (t) => { const f = makeFactory(t, { worker: pinned({ build, review: async () => ({ exitCode: 1, output: '\u{1F600}'.repeat(3000) + 'x' }) }) }); await keep(t, f, (await f.go()).id, 'L3', 'NEEDS_ATTENTION'); });
test('L2', async (t) => { const f = makeFactory(t, { config: { checks: [{ name: 'c \ud800', command: ['node', '-e', 'process.stdout.write("\\u{1F600}".repeat(5000)+"x\\0\\x01")'] }] } }); await keep(t, f, (await f.go()).id, 'L2'); });
test('names', async (t) => {
  const f = makeFactory(t, { worker: makeWorker({ build: (p) => put(p, { 'a\u0001\n"\\\u2028\u{1F600}': 'x\0' }), review: () => JSON.stringify({ summary: '\0\u2028\uffff', findings: [{ severity: 'advice', file: '\udc00', message: '__proto__' }] }) }) });
  await keep(t, f, (await f.go()).id, 'names');
});
for (const [name, n] of [['fraction', 1.5], ['negative', -3], ['huge', 1e300]] as const) {
  test(`tokens-${name}`, async (t) => {
    const inner = makeWorker();
    const worker = { ...inner, pin: () => {
      const p = inner.pin() as any;
      const use = { tool: 'pi', version: null, billing: 'key', provider: null, model: null, usage: { inputTokens: n, outputTokens: 1, cachedInputTokens: 0, costUsd: null } };
      return { ...p, build: async (...a: any[]) => ({ ...(await p.build(...a)), use }) };
    } } as unknown as Worker;
    const f = makeFactory(t, { worker });
    await keep(t, f, (await f.go()).id, `tokens-${name}`);
  });
}
test('findings', async (t) => {
  const message = '\u6f22'.repeat(990_000);
  const f = makeFactory(t, { config: { maxAttempts: 1 }, worker: makeWorker({ review: () => JSON.stringify({ summary: 's', findings: [{ severity: 'blocking', file: null, message }] }) }) });
  let id = '';
  for (let i = 0; i < 23; i++) id = (await f.go()).id;
  await f.engine.act(id, { type: 'cancel' } as any, { kind: 'human', name: 'me' } as any);
  await keep(t, f, id, 'findings', 'CANCELLED');
});

test('cancel while publishing and after publishing is refused', async (t) => {
  const f = makeFactory(t);
  const at = await serve(t, f);
  const act = async (id: string, body: unknown) => (await fetch(`${at}/api/runs/${id}/actions`, { method: 'POST', headers: { ...signIn, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  for (let i = 0; i < 10; i++) {
    const run = await f.go();
    const [a, ...c] = await Promise.all([act(run.id, { type: 'approve', sha: run.headSha }), act(run.id, { type: 'cancel' }), act(run.id, { type: 'cancel' })]);
    const said = await Promise.all(c.map((r) => r.text()));
    if (i === 0) t.diagnostic(said.join(' '));
    await f.engine.idle();
    const end = f.get(run.id).state;
    assert.equal(end, a.status === 200 ? 'DONE' : 'CANCELLED');
    assert.equal(c.some((r) => r.status === 200), end === 'CANCELLED');
    assert.equal((await act(run.id, { type: 'cancel' })).status, 409);
    assert.equal(f.get(run.id).state, end);
  }
});
