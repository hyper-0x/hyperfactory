import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { transition } from '../src/core/machine.ts';
import type { Engine, Run, RunEvent } from '../src/contract.ts';
import { createPaperclip } from '../src/paperclip/paperclip.ts';
import { createServer } from '../src/server/server.ts';
import { openStore } from '../src/store/store.ts';
import { cleanup, eventually, human, initRepo, makeConfig, node, processes, put, script, system, tempDir } from './helpers.ts';

const token = 'ab'.repeat(32);
const WAIT = 20_000;

/** A data folder with the fake installed as Paperclip. */
function dataFolder(t: TestContext, fake: object = {}): string {
  const data = join(tempDir(t), 'data');
  const fixture = pathToFileURL(join(import.meta.dirname, 'fixtures/fake-paperclip.ts')).href;
  script(join(data, 'tools/paperclip/node_modules/.bin/paperclipai'), `#!/usr/bin/env node\nimport(${JSON.stringify(fixture)});\n`);
  put(data, { 'tools/paperclip/node_modules/paperclipai/package.json': '{"version":"1.2.3"}', 'fake.json': JSON.stringify(fake) });
  return data;
}
/** Every process started from this data folder. */
const left = (data: string) => processes().filter((p) => p.command.includes(data) && p.pid !== process.pid);
function noneLeft(t: TestContext, data: string) {
  cleanup(t, () => { for (const p of left(data)) try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ } });
}

/** The connection behind the real server, with a store whose runs the test moves itself. */
async function connect(t: TestContext, data: string, startMs?: number) {
  noneLeft(t, data);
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
  const paperclip = createPaperclip({ dataDir: data, engine, store, startMs });
  const connections = { subscribe: () => () => {} } as never;
  const server = createServer({ engine, store, config, connections, paperclip, webDir: data, token });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanup(t, async () => { await paperclip.stop(); server.close(); server.closeAllConnections(); store.close(); });
  paperclip.boot(address);

  const app = async (path: string, body?: unknown) => {
    const reply = await fetch(address + path, { method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
    return { status: reply.status, json: (await reply.json()) as any };
  };
  /** To the call route as written, Host and all. */
  const raw = (method: string, headers: Record<string, string>, body?: string) => new Promise<number>((done, failed) => {
    http.request(`${address}/paperclip/call`, { method, headers: { 'content-type': 'application/json', ...headers }, agent: false }, (res) => { res.resume(); done(res.statusCode!); })
      .on('error', failed).end(body);
  });
  const reaches = (state: string) => eventually(`Paperclip is ${state}`, WAIT, () => paperclip.status().state === state);
  const on = async () => { assert.equal((await app('/api/paperclip/on', {})).status, 202); await reaches('on'); };
  const fake = async (path = '', body?: unknown) => (await fetch(`${paperclip.status().url}/api/test${path}`, body ? { method: 'POST', body: JSON.stringify(body) } : {})).json() as Promise<any>;
  const assign = (input: object) => fake('/assign', input) as Promise<{ issueId: string; runId: string; reply: number }>;
  const issue = async (id: string) => (await fake()).issues.find((i: any) => i.id === id);
  const patches = async (id: string) => (await fake()).patches.filter((p: any) => p.issueId === id);
  const handedOver = (id: string) => eventually('handed over', WAIT, async () => (await issue(id)).assigneeUserId === 'local-board');
  const told = (id: string, status: string) => eventually(`told ${status}`, WAIT, async () => (await patches(id)).findLast((p: any) => p.status)?.status === status);
  const runs = () => store.listRuns();
  const move = (run: Run, ...events: RunEvent[]) => {
    for (const event of events) assert.ok(store.apply(run.id, event, transition, config, new Date().toISOString()).ok, event.type);
    notify(run.id);
  };
  const saved = () => JSON.parse(readFileSync(join(data, 'paperclip.json'), 'utf8'));
  return { paperclip, store, address, app, raw, reaches, on, fake, assign, issue, patches, handedOver, told, runs, move, saved };
}

const attempt = 1;
const built: RunEvent[] = [
  { type: 'start', actor: system, baseSha: 'base', branch: 'b', worktreePath: '/unused' },
  { type: 'worker_exit', actor: system, attempt, exitCode: 0, headSha: 'head', changedFiles: ['f'], log: '', use: null },
  { type: 'checks_done', actor: system, attempt, sha: 'head', results: [{ name: 'pass', exitCode: 0, durationMs: 1, log: '' }] },
  { type: 'review_done', actor: system, attempt, sha: 'head', review: { summary: '', findings: [] }, use: null },
];
const published: RunEvent[] = [
  { type: 'approve', actor: human, sha: 'head' },
  { type: 'published', actor: system, sha: 'head', ref: 'r' },
];
const broken: RunEvent[] = [built[0]!, { type: 'failed', actor: system, attempt, reason: 'git commit failed: fatal: /Users/someone/secret sk-KEY' }];

describe('paperclip', { concurrency: 4 }, () => {
  test('not installed: missing, and nothing to switch', async (t) => {
    const m = await connect(t, join(tempDir(t), 'data-without'));
    assert.deepEqual((await m.app('/api/paperclip')).json, { state: 'missing', url: null, version: null, detail: 'Paperclip is not installed.' });
    assert.equal((await m.app('/api/paperclip/on', {})).status, 409);
    assert.equal((await m.app('/api/paperclip/off', {})).status, 409);
    assert.equal(await m.raw('POST', {}, '{}'), 503);
    assert.equal(await m.raw('HEAD', {}), 405);
    assert.equal((await fetch(`${m.address}/api/paperclip`)).status, 401);
    assert.equal((await fetch(`${m.address}/api/paperclip/on`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status, 401);
  });

  test('switched on: its own environment, our agent, and a call route that only its secret opens', async (t) => {
    const data = dataFolder(t);
    const m = await connect(t, data);
    assert.deepEqual((await m.app('/api/paperclip')).json, { state: 'off', url: null, version: '1.2.3', detail: null });
    const events = await fetch(`${m.address}/api/events`, { headers: { authorization: `Bearer ${token}` } });
    const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
    await m.on();
    let text = '';
    while (!text.includes('data: {"paperclip":true}')) text += (await reader.read()).value;
    await reader.cancel();
    assert.match(m.paperclip.status().url!, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal((await m.app('/api/paperclip/on', {})).status, 409);

    const folder = join(data, 'paperclip');
    const { args, env } = JSON.parse(readFileSync(join(folder, 'seen.json'), 'utf8'));
    assert.deepEqual(args, ['onboard', '--yes', '--no-install-service', '--bind', 'loopback', '--data-dir', folder]);
    delete env.__CF_USER_TEXT_ENCODING; // macOS adds it itself
    assert.deepEqual(Object.keys(env).sort(), ['DO_NOT_TRACK', 'HOME', 'LANG', 'PAPERCLIP_HOME', 'PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST', 'PAPERCLIP_NO_BROWSER', 'PAPERCLIP_TELEMETRY_DISABLED', 'PATH', 'PORT']);
    assert.equal(env.HOME, join(folder, 'home'));
    assert.equal(env.PATH.split(delimiter)[0], dirname(node));
    assert.equal(env.PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST, m.address);

    const db = await m.fake();
    const [company, agent] = [db.companies[0], db.agents[0]];
    assert.deepEqual([db.companies.length, company.name, db.agents.length, agent.name, agent.adapterType], [1, 'Hyperfactory', 1, 'Factory', 'http']);
    assert.equal(agent.adapterConfig.url, `${m.address}/paperclip/call`);
    assert.equal(agent.probe, 405);
    const secret = agent.adapterConfig.headers['x-factory-secret'];
    assert.match(secret, /^[0-9a-f]{64}$/);
    assert.deepEqual([m.saved().companyId, m.saved().agentId], [company.id, agent.id]);
    assert.ok(!readFileSync(join(data, 'paperclip.json'), 'utf8').includes(secret));
    assert.ok(!left(data).some((p) => p.command.includes(secret)));

    const call = JSON.stringify({ agentId: agent.id, runId: 'r1', context: { issueId: 'i1' } });
    const right = { 'x-factory-secret': secret };
    assert.equal(await m.raw('POST', {}, call), 401);
    assert.equal(await m.raw('POST', { 'x-factory-secret': 'no' }, call), 401);
    assert.equal(await m.raw('POST', { authorization: `Bearer ${token}` }, call), 401);
    assert.equal(await m.raw('GET', right), 405);
    assert.equal(await m.raw('HEAD', right), 405);
    assert.equal(await m.raw('POST', { ...right, host: 'evil.example' }, call), 403);
    assert.equal(await m.raw('POST', { ...right, origin: 'http://evil.example' }, call), 403);
    assert.equal(await m.raw('POST', right, JSON.stringify({ agentId: 'other', runId: 'r1', context: { issueId: 'i1' } })), 400);
    assert.equal(await m.raw('POST', right, JSON.stringify({ agentId: agent.id, runId: 'r1', context: { issueId: '../../companies' } })), 400);
    assert.equal(await m.raw('POST', right, JSON.stringify({ agentId: agent.id })), 400);
    assert.equal(await m.raw('POST', right, `"${'x'.repeat(1024 * 1024)}"`), 413);
    assert.equal(await m.raw('POST', right, call), 200); // no such task: nothing happens
    for (const path of ['/api/state', '/api/paperclip']) assert.equal((await fetch(m.address + path, { headers: right })).status, 401);
    assert.equal((await fetch(`${m.address}/api/runs`, { method: 'POST', body: '{"title":"x","description":""}', headers: { ...right, 'content-type': 'application/json' } })).status, 401);
    assert.equal(m.runs().length, 0);
  });

  test('a task becomes one run, is handed to the person, and hears every change of state', async (t) => {
    const m = await connect(t, dataFolder(t));
    await m.on();
    const first = await m.assign({ title: `  ${'t'.repeat(300)}`, description: 'do it' });
    assert.equal(first.reply, 200);
    await m.handedOver(first.issueId);
    await m.told(first.issueId, 'in_progress');
    const [run] = m.runs();
    assert.deepEqual([m.runs().length, run!.title, run!.description], [1, 't'.repeat(200), 'do it']);
    assert.deepEqual(run!.source, { kind: 'paperclip', taskId: first.issueId, label: 'HYP-1' });

    // Called again while the run is open: only handed over again.
    await m.assign({ issueId: first.issueId });
    await m.handedOver(first.issueId);
    assert.equal(m.runs().length, 1);

    m.move(run!, ...built);
    await m.told(first.issueId, 'in_review');
    assert.match((await m.patches(first.issueId)).at(-1).comment, /approve it in Hyperfactory/i);
    m.move(run!, ...published);
    await m.told(first.issueId, 'done');
    const written = (await m.patches(first.issueId)).filter((p: any) => p.status);
    assert.deepEqual(written.map((p: any) => p.status), ['in_progress', 'in_review', 'done']);
    assert.ok(written.every((p: any) => p.comment));

    // Assigned again after the end: a second run.
    await m.assign({ issueId: first.issueId });
    await eventually('a second run', WAIT, () => m.runs().length === 2);
    await m.handedOver(first.issueId);
    const second = m.runs()[0]!;
    m.move(second, ...broken);
    await m.told(first.issueId, 'in_review');
    const comment = (await m.patches(first.issueId)).at(-1).comment;
    assert.equal(comment, 'Factory: this run needs your attention in Hyperfactory.');
    m.move(second, { type: 'cancel', actor: human });
    await m.told(first.issueId, 'cancelled');
    assert.equal((await m.fake()).early, 0, 'never handed over during the call');
  });

  test('no run for a task that cannot be one, is not ours, or is gone', async (t) => {
    const m = await connect(t, dataFolder(t));
    await m.on();
    const empty = await m.assign({ title: '   ', description: 'x' });
    const long = await m.assign({ title: 'x', description: 'x'.repeat(20_001) });
    for (const [{ issueId }, why] of [[empty, /title is empty/], [long, /longer than 20000/]] as const) {
      await m.handedOver(issueId);
      assert.equal((await m.issue(issueId)).status, 'in_review');
      assert.match((await m.patches(issueId))[0].comment, why);
    }
    const other = await m.assign({ title: 'not ours', description: '', to: null });
    const fits = await m.assign({ title: 'x', description: 'x'.repeat(20_000) });
    await m.handedOver(fits.issueId);
    assert.deepEqual(m.runs().map((r) => r.source!.taskId), [fits.issueId]);
    assert.deepEqual(await m.patches(other.issueId), []);

    // A deleted task is ignored, and its run is left alone.
    await m.fake('/set', { issues: [] });
    m.move(m.runs()[0]!, ...built);
    await eventually('noted', WAIT, () => m.saved().told[m.runs()[0]!.id] === 'in_review');
    assert.equal(m.runs()[0]!.state, 'AWAITING_APPROVAL');
  });

  test('a failed write is tried again, and an end is told before a new run', async (t) => {
    const m = await connect(t, dataFolder(t));
    await m.on();
    const a = await m.assign({ title: 'a', description: '' });
    await m.handedOver(a.issueId);
    await m.told(a.issueId, 'in_progress');
    const run = m.runs()[0]!;
    await m.fake('/set', { failWrites: true });
    m.move(run, ...built, ...published);
    await m.assign({ issueId: a.issueId });
    await new Promise((done) => setTimeout(done, 800));
    assert.deepEqual([m.saved().told[run.id], run.id === m.runs()[0]!.id, m.runs().length], ['in_progress', true, 1]);
    await m.fake('/set', { failWrites: false });
    await m.assign({ issueId: a.issueId });
    await m.told(a.issueId, 'done');
    assert.equal(m.runs().length, 1, 'only told');
  });

  test('the switch and the ids are remembered; what changed while off is told when on again', async (t) => {
    const data = dataFolder(t);
    let m = await connect(t, data);
    await m.on();
    const a = await m.assign({ title: 'a', description: '' });
    await m.handedOver(a.issueId);
    await m.told(a.issueId, 'in_progress');
    const run = m.runs()[0]!;
    const before = await m.fake();

    assert.equal((await m.app('/api/paperclip/off', {})).status, 202);
    await m.reaches('off');
    assert.deepEqual(left(data), []);
    assert.equal(m.saved().enabled, false);
    assert.equal((await m.app('/api/paperclip/off', {})).status, 409);
    m.move(run, ...built);
    await m.on();
    await m.told(a.issueId, 'in_review');
    const after = await m.fake();
    assert.deepEqual([after.companies, after.agents.length, after.agents[0].id], [before.companies, 1, before.agents[0].id]);
    assert.notEqual(after.agents[0].adapterConfig.headers['x-factory-secret'], before.agents[0].adapterConfig.headers['x-factory-secret']);

    // Stopped with the switch on: the next start of the service starts it again, with our new address.
    await m.paperclip.stop();
    assert.deepEqual(left(data), []);
    m = await connect(t, data);
    await m.reaches('on');
    assert.equal((await m.fake()).agents[0].adapterConfig.url, `${m.address}/paperclip/call`);

    // Paperclip no longer has the company: both are made again.
    await m.fake('/set', { companies: [], agents: [] });
    await m.paperclip.stop();
    m = await connect(t, data);
    await m.reaches('on');
    assert.notEqual(m.saved().companyId, before.companies[0].id);
    assert.equal((await m.fake()).agents.length, 1);
  });

  test('a program that stops by itself is failed, is not started again, and can be switched on again', async (t) => {
    const data = dataFolder(t, { exit: true });
    const m = await connect(t, data);
    await m.app('/api/paperclip/on', {});
    await m.reaches('failed');
    assert.equal(m.paperclip.status().detail, 'Paperclip stopped by itself.');
    await new Promise((done) => setTimeout(done, 500));
    assert.deepEqual([m.paperclip.status().state, left(data)], ['failed', []]);
    put(data, { 'fake.json': '{}' });
    await m.on();
    for (const p of left(data).filter((p) => !p.command.includes('database-of-'))) process.kill(p.pid, 'SIGKILL');
    await m.reaches('failed');
    await eventually('its database went with it', WAIT, () => left(data).length === 0);
  });

  test('switched off while still starting: off, and nothing is left', async (t) => {
    const data = dataFolder(t, { health: false, stubborn: true });
    const m = await connect(t, data);
    await m.app('/api/paperclip/on', {});
    await eventually('the program runs', WAIT, () => left(data).length === 2);
    assert.equal((await m.app('/api/paperclip/off', {})).json.state, 'stopping');
    assert.equal((await m.app('/api/paperclip/on', {})).status, 409);
    await m.reaches('off');
    assert.deepEqual(left(data), []);
  });

  test('a run saved before runs had a source reads back without one', (t) => {
    const file = join(tempDir(t), 'factory.db');
    let store = openStore(file);
    const { id } = store.createRun({ title: 'x', description: '' }, new Date().toISOString());
    store.close();
    const db = new DatabaseSync(file);
    db.exec("UPDATE runs SET data = json_remove(data, '$.source')");
    db.close();
    store = openStore(file);
    cleanup(t, () => store.close());
    assert.deepEqual([store.getRun(id)!.source, store.listRuns()[0]!.source], [null, null]);
  });

  test('a restart between the answer and the hand-over: handed over without a second assignment', async (t) => {
    const data = dataFolder(t);
    let m = await connect(t, data);
    await m.on();
    await m.fake('/set', { hold: true }); // Paperclip's run does not end, so the hand-over waits
    const a = await m.assign({ title: 'a', description: '' });
    await eventually('a run', WAIT, () => m.runs().length === 1);
    assert.ok((await m.issue(a.issueId)).assigneeAgentId);
    const { source } = m.runs()[0]!;
    await m.paperclip.stop();

    m = await connect(t, data);
    m.store.createRun({ title: 'a', description: '', source }, new Date().toISOString()); // the same store after a real restart
    await m.reaches('on');
    await m.handedOver(a.issueId);
    await m.told(a.issueId, 'in_progress');
    assert.deepEqual([m.runs().length, (await m.fake()).early], [1, 0]);
  });

  test('a first start that never saved a company: its folder is kept aside, and a new one made', async (t) => {
    const data = dataFolder(t);
    put(data, { 'paperclip/instances/half-made': 'x' });
    const m = await connect(t, data);
    await m.on();
    const aside = readdirSync(data).filter((name) => name.startsWith('paperclip-unfinished-'));
    assert.equal(aside.length, 1);
    assert.equal(readFileSync(join(data, aside[0]!, 'instances/half-made'), 'utf8'), 'x');
    assert.ok(!existsSync(join(data, 'paperclip/instances/half-made')));

    // With a company saved the folder stays where it is.
    await m.app('/api/paperclip/off', {});
    await m.reaches('off');
    await m.on();
    assert.equal(readdirSync(data).filter((name) => name.startsWith('paperclip-unfinished-')).length, 1);
  });

  test('paperclip.json that cannot be read: failed, and nothing is moved or written', async (t) => {
    for (const text of ['{ nope', 'null']) {
      const data = dataFolder(t);
      put(data, { 'paperclip.json': text, 'paperclip/instances/kept': 'x' });
      const m = await connect(t, data);
      assert.deepEqual([m.paperclip.status().state, m.paperclip.status().detail], ['failed', 'The file paperclip.json in the data folder cannot be read.']);
      assert.equal((await m.app('/api/paperclip/on', {})).json.state, 'failed');
      assert.equal(readFileSync(join(data, 'paperclip.json'), 'utf8'), text);
      assert.deepEqual([readdirSync(data).filter((name) => name.startsWith('paperclip-')), existsSync(join(data, 'paperclip/instances/kept')), left(data)], [[], true, []]);
    }
  });

  test('not ready in time: failed, and nothing is left', async (t) => {
    const data = dataFolder(t, { health: false, stubborn: true });
    const m = await connect(t, data, 1500);
    await m.app('/api/paperclip/on', {});
    assert.equal(await m.raw('POST', {}, '{}'), 503);
    await m.reaches('failed');
    assert.equal(m.paperclip.status().detail, 'Paperclip did not get ready in time.');
    await eventually('all gone', WAIT, () => left(data).length === 0);
  });

  for (const how of ['SIGTERM', 'SIGKILL'] as const) test(`${how} of the service leaves neither Paperclip nor its database`, async (t) => {
    const data = dataFolder(t, { stubborn: true });
    noneLeft(t, data);
    const host = spawn(node, [join(import.meta.dirname, 'fixtures/paperclip-host.ts'), data], { stdio: ['ignore', 'pipe', 'inherit'] });
    const ended = once(host, 'exit');
    cleanup(t, async () => { host.kill('SIGKILL'); await ended; });
    await once(host.stdout, 'data', { signal: AbortSignal.timeout(WAIT) });
    assert.equal(left(data).length, 3, 'service, Paperclip, database');
    host.kill(how);
    await eventually('all gone', WAIT, () => left(data).length === 0);
  });

  test('the service: starts it when the switch is on, and stops it when it stops', { skip: process.platform !== 'darwin' }, async (t) => {
    const data = dataFolder(t);
    noneLeft(t, data);
    const root = dirname(data);
    put(root, { 'config.json': JSON.stringify(makeConfig(initRepo(join(root, 'repo')))) });
    put(data, { 'paperclip.json': '{"enabled":true}' });
    const child = spawn(node, [join(import.meta.dirname, '../src/main.ts')], { env: { ...process.env, PORT: '0', FACTORY_CONFIG: join(root, 'config.json'), FACTORY_DATA: data }, stdio: ['ignore', 'pipe', 'inherit'] });
    const ended = once(child, 'exit');
    cleanup(t, async () => { child.kill('SIGKILL'); await ended; });
    const { url, token } = JSON.parse(String((await once(child.stdout, 'data', { signal: AbortSignal.timeout(WAIT) }))[0]));
    await eventually('on', WAIT, async () => ((await (await fetch(`${url}/api/paperclip`, { headers: { authorization: `Bearer ${token}` } })).json()) as { state: string }).state === 'on');
    child.kill('SIGTERM');
    assert.deepEqual(await ended, [0, null]);
    assert.deepEqual(left(data).filter((p) => p.pid !== child.pid), []);
  });
});
