// Half of a surrogate pair is no text: the window cannot read a reply that has one.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { number } from '../src/connections/tools/adapter.ts';
import type { Worker } from '../src/contract.ts';
import { cut, parseConfig } from '../src/core/guards.ts';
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

test('a huge review is cut where it is taken, still blocks, and the list stays small', async (t) => {
  // Each character is two units, after one that is one: a cut by units would split one.
  const long = `x${'\u{1F600}'.repeat(1500)}`;
  const findings = [...Array(150).fill({ severity: 'advice', file: null, message: long }), { severity: 'blocking', file: long, message: long }];
  const f = makeFactory(t, { config: { maxAttempts: 1 }, worker: makeWorker({ review: () => JSON.stringify({ summary: long, findings }) }) });
  const run = await f.go();
  assert.equal(run.state, 'NEEDS_ATTENTION');
  const review = f.store.events(run.id).map((e) => e.event).find((e) => e.type === 'review_done')!.review!;
  assert.equal(review.findings.length, 100);
  assert.equal(review.findings[0]!.severity, 'blocking');
  assert.match(review.summary, / \[cut: \d+ more characters\] \[cut: 51 more findings\]$/);
  for (const text of [review.summary, review.findings[0]!.file!, review.findings[0]!.message]) {
    assert.ok(text.isWellFormed() && text.length < 2100, `${text.length}`);
  }
  assert.match(review.findings[0]!.message, /\[cut: \d+ more characters\]$/);
  const [state, detail] = await replies(t, f, run.id);
  const listed = JSON.parse(state!).runs[0];
  assert.ok(listed.feedback.length < 400 && listed.reason.length < 400);
  assert.equal(JSON.parse(detail!).run.feedback, f.get(run.id).feedback);
});

test('a number of tokens the app cannot read is not sent', async (t) => {
  for (const inputTokens of [1.5, -3, 1e300]) {
    const inner = makeWorker();
    const use = { tool: 'pi', version: null, billing: 'key', provider: null, model: null, usage: { inputTokens, outputTokens: 1, cachedInputTokens: 0, costUsd: null } };
    const worker = { ...inner, pin: () => {
      const p = inner.pin() as any;
      return { ...p, build: async (...a: any[]) => ({ ...(await p.build(...a)), use }) };
    } } as unknown as Worker;
    const f = makeFactory(t, { worker });
    const run = await f.go();
    const [, detail] = await replies(t, f, run.id);
    const sent = JSON.parse(detail!).events.find((e: any) => e.event.type === 'worker_exit').event.use;
    assert.deepEqual(sent, { ...use, usage: null }, `${inputTokens}`);
    assert.equal(number(inputTokens), 0);
  }
  assert.equal(number(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
});

test('a saved setup with limits over 20 starts, counts as 20 and keeps the rest', (t) => {
  const config = { ...makeFactory(t).config, maxAttempts: 50, maxActiveRuns: 5_000_000_000, protectedPaths: ['docs'] };
  const before = JSON.stringify(config);
  const read = parseConfig(config);
  assert.deepEqual(read.ok && read.config, { ...config, maxAttempts: 20, maxActiveRuns: 20 });
  assert.equal(JSON.stringify(config), before);
});

test('a long failure is cut once, and says how much is gone', async (t) => {
  const long = 'x'.repeat(9000);
  const f = makeFactory(t, { worker: pinned({
    build: async () => { throw new Error(long); },
    review: async () => ({ exitCode: 1, output: '' }),
  }) });
  const run = await f.go();
  const [, kept, gone] = /^([\s\S]*) \[cut: (\d+) more characters\]$/.exec(run.reason!)!;
  const event = f.store.events(run.id).map((e) => e.event).findLast((e) => e.type === 'failed')!;
  assert.equal(event.reason, run.reason);
  assert.equal(kept!.length + Number(gone), long.length);
  assert.ok(run.reason!.length <= 8000);
  assert.equal(cut(run.reason!, 8000), run.reason);
});
