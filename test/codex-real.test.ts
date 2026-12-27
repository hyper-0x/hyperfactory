// What the real codex does with its sign-in, against a pretend server where every renewal token works once.
// Only where FACTORY_CODEX names a codex of the tested version (on GitHub: the ci workflow). Invented sign-ins;
// nothing leaves this computer.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { renewCodex, type Renewal } from '../src/connections/codex-renewal.ts';
import { codex } from '../src/connections/tools/codex.ts';
import { cleanup, eventually, linux, node, put, tempDir } from './helpers.ts';

const program = process.env.FACTORY_CODEX ?? '';
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (seconds: number, jti: string) => `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ exp: Math.floor(Date.now() / 1000) + seconds, jti, 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-invented', chatgpt_plan_type: 'plus', chatgpt_user_id: 'user-invented', user_id: 'user-invented' } })}.c2ln`;

/** The sign-in server and the backend. A renewal token is used up when it arrives. */
async function pretend(t: TestContext, expiresIn: number, config = '') {
  const state = { current: 0, sent: [] as string[], delay: 500 };
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk)).on('end', async () => {
      if (!request.url!.startsWith('/oauth/token')) return response.writeHead(401, { 'content-type': 'application/json' }).end('{"detail":"Unauthorized"}');
      const sent: string = JSON.parse(body).refresh_token;
      state.sent.push(sent);
      const good = sent === `rt-${state.current}`;
      if (good) state.current++;
      const number = state.current;
      await sleep(state.delay);
      response.on('error', () => {});
      if (!good) return response.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"code":"refresh_token_reused"}}');
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ id_token: jwt(864_000, 'id'), access_token: jwt(864_000, `at-${number}`), refresh_token: `rt-${number}` }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  cleanup(t, () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const home = tempDir(t);
  const file = join(home, '.codex/auth.json');
  put(home, {
    '.codex/auth.json': JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: jwt(3600, 'id'), access_token: jwt(expiresIn, 'at-0'), refresh_token: 'rt-0', account_id: 'acc-invented' }, last_refresh: new Date().toISOString() }),
    '.codex/config.toml': config,
    'cwd/.keep': '',
  });
  // Whatever is not pointed at the pretend server goes to a port that refuses.
  const env = { PATH: process.env.PATH!, HOME: home, CODEX_HOME: join(home, '.codex'), CODEX_REFRESH_TOKEN_URL_OVERRIDE: `${address}/oauth/token`, HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' };
  // What the adapter takes: the form of its `--version` is part of what is tried here.
  assert.ok(codex.tested!(execFileSync(program, ['--version'], { env, encoding: 'utf8' }).trim().split('\n')[0]!));
  const options = { program, env, home, cwd: join(home, 'cwd'), billing: 'plan' as const };
  const renew = (changes: Partial<Renewal> = {}) => renewCodex({ ...options, signal: AbortSignal.timeout(90_000), ...changes });
  const saved = () => JSON.parse(readFileSync(file, 'utf8')).tokens.refresh_token as string;
  return { state, address, home, env, options, renew, saved };
}

describe('the real codex and its sign-in', { skip: (!linux || !program) && 'only with FACTORY_CODEX, on Linux' }, () => {
  test('about to run out: one request, and the new token is saved; far from it: none', async (t) => {
    const near = await pretend(t, 60);
    assert.equal(await near.renew(), null);
    assert.deepEqual([near.state.sent, near.saved()], [['rt-0'], 'rt-1']);
    const far = await pretend(t, 864_000);
    assert.equal(await far.renew(), null);
    assert.deepEqual([far.state.sent, far.saved()], [[], 'rt-0']);
  });

  test('the service is killed in the middle and a new one renews: no token is sent twice', async (t) => {
    const w = await pretend(t, 60);
    w.state.delay = 5000;
    const source = new URL('../src/connections/codex-renewal.ts', import.meta.url).href;
    const service = spawn(node, ['--input-type=module', '-e', `const { renewCodex } = await import(${JSON.stringify(source)}); await renewCodex({ ...${JSON.stringify(w.options)}, signal: AbortSignal.timeout(90000) });`], { stdio: ['ignore', 'ignore', 'inherit'] });
    const ended = once(service, 'exit');
    cleanup(t, async () => { service.kill('SIGKILL'); await ended; });
    await eventually('asked', 30_000, () => w.state.sent.length > 0);
    service.kill('SIGKILL');
    await ended;
    assert.equal(await w.renew(), null);
    assert.deepEqual([w.state.sent, w.saved()], [['rt-0'], 'rt-1']);
  });

  test('a provider of the user’s own, with a program that fetches its token: not run', async (t) => {
    const w = await pretend(t, 60);
    const ran = join(w.home, 'ran');
    put(w.home, { '.codex/config.toml': `model_provider = "mine"\n[model_providers.mine]\nname = "mine"\nbase_url = "${w.address}/v1"\n[model_providers.mine.auth]\ncommand = "/bin/sh"\nargs = ["-c", "touch ${ran}; echo token"]\n` });
    assert.equal(await w.renew(), null);
    assert.equal(existsSync(ran), false);
    assert.equal(w.saved(), 'rt-1');
  });

  test('a sign-in that ran out inside a step ends it with a sentence, and nothing is renewed', async (t) => {
    const w = await pretend(t, -60);
    const stateDir = tempDir(t);
    const call = codex.prepare({ mode: 'build', model: null, provider: null, key: null, stateDir, home: w.home, worktree: join(w.home, 'cwd'), marker: 'm', program, port: null });
    const command = [...call.command.slice(0, -1), '-c', `chatgpt_base_url="${w.address}/backend-api/"`, '-c', `openai_base_url="${w.address}/v1"`, '-'];
    const child = spawn(command[0]!, command.slice(1), { cwd: join(w.home, 'cwd'), env: { ...w.env, ...call.env, CODEX_HOME: w.env.CODEX_HOME }, stdio: ['pipe', 'pipe', 'ignore'], detached: true });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stdin.end('say hi');
    const limit = setTimeout(() => process.kill(-child.pid!, 'SIGKILL'), 60_000);
    await once(child, 'close');
    clearTimeout(limit);
    assert.match(codex.read(output).error!, /sign-in ran out or was refused during this step/, output);
    assert.deepEqual([w.state.sent, w.saved()], [[], 'rt-0']);
  });
});
