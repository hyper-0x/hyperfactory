// Half of a surrogate pair is no text: the window cannot read a reply that has one.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { createPaperclip } from '../src/paperclip/paperclip.ts';
import { createServer } from '../src/server/server.ts';
import { makeFactory, noConnections } from './factory.ts';
import { cleanup, makeWorker, pinned, put } from './helpers.ts';
import { signIn, token } from './serve.ts';

const half = /\\ud[89a-f][0-9a-f]{2}/i;

/** The replies for this run as they are sent. */
async function replies(t: TestContext, f: ReturnType<typeof makeFactory>, id: string): Promise<string[]> {
  const server = createServer({ engine: f.engine, store: f.store, config: f.config, connections: noConnections(t), paperclip: createPaperclip(f), webDir: f.root, token });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup(t, () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Promise.all(['/api/state', `/api/runs/${id}`, `/api/runs/${id}/diff`].map(async (path) => {
    const reply = await fetch(address + path, { headers: signIn });
    assert.equal(reply.status, 200, path);
    return reply.text();
  }));
}

/** What was saved keeps what it was given; only what is sent is made whole. */
async function sentWhole(t: TestContext, f: ReturnType<typeof makeFactory>, id: string) {
  const saved = () => JSON.stringify([f.store.getRun(id), f.store.events(id)]);
  const before = saved();
  assert.match(before, half, 'nothing here to make whole');
  for (const reply of await replies(t, f, id)) assert.doesNotMatch(reply, half);
  assert.equal(saved(), before);
}

test('half a character in a review is not sent', async (t) => {
  const f = makeFactory(t, { worker: makeWorker({ review: () => '{"summary":"ok \\ud800","findings":[]}' }) });
  const run = await f.go();
  assert.equal(run.state, 'AWAITING_APPROVAL');
  await sentWhole(t, f, run.id);
});

test('a reason cut in the middle of a character is not sent so', async (t) => {
  const f = makeFactory(t, { worker: pinned({
    build: async ({ worktreePath }) => { put(worktreePath, { 'a.txt': 'x' }); return { exitCode: 0, log: '' }; },
    review: async () => ({ exitCode: 1, output: '\u{1F600}'.repeat(3000) + 'x' }),
  }) });
  const run = await f.go();
  assert.equal(run.state, 'NEEDS_ATTENTION');
  await sentWhole(t, f, run.id);
});

test('a check log cut in the middle of a character is not sent so', async (t) => {
  // 8000 characters are kept: an odd number after a row of pairs splits one.
  const f = makeFactory(t, { config: { checks: [{ name: 'c', command: ['node', '-e', 'process.stdout.write("\\u{1F600}".repeat(5000)+"x")'] }] } });
  const run = await f.go();
  assert.equal(run.state, 'AWAITING_APPROVAL');
  await sentWhole(t, f, run.id);
});
