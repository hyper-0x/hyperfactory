// What the real codex does with its sign-in, against a pretend server where every renewal token works once.
// Only where FACTORY_CODEX names a codex of the tested version (on GitHub: the ci workflow). Invented sign-ins.
// On macOS codex is run in a sandbox that reaches this computer only: one of its requests at the start ignores
// the proxy.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { renewCodex, type Renewal } from '../src/connections/codex-renewal.ts';
import { codex } from '../src/connections/tools/codex.ts';
import { programFolders } from '../src/connections/worker.ts';
import { sandboxed } from '../src/engine/sandbox.ts';
import { cleanup, eventually, linux, mac, node, put, tempDir } from './helpers.ts';

const program = process.env.FACTORY_CODEX ?? '';
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (seconds: number, jti: string) => `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ exp: Math.floor(Date.now() / 1000) + seconds, jti, 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-invented', chatgpt_plan_type: 'plus', chatgpt_user_id: 'user-invented', user_id: 'user-invented' } })}.c2ln`;

const HERE_ONLY = '(version 1)(allow default)(deny network-outbound (remote ip))(allow network-outbound (remote ip "localhost:*"))';

/**
 * The sign-in server, the backend and the proxy. A renewal token is used up when it arrives; the backend refuses
 * everything.
 */
async function pretend(t: TestContext, expiresIn: number, config = '') {
  const state = { current: 0, sent: [] as string[], delay: 500, bearers: [] as string[], proxied: [] as string[] };
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk)).on('end', async () => {
      if (request.headers.authorization) state.bearers.push(request.headers.authorization);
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
  server.on('connect', (request, socket) => {
    state.proxied.push(request.url!);
    socket.on('error', () => {});
    socket.destroy();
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
  // Whatever is not pointed at the pretend server is asked of it as a proxy, and noted.
  const env = { PATH: `${dirname(node)}:${process.env.PATH}`, HOME: home, CODEX_HOME: join(home, '.codex'), CODEX_REFRESH_TOKEN_URL_OVERRIDE: `${address}/oauth/token`, HTTPS_PROXY: address, HTTP_PROXY: address, NO_PROXY: '127.0.0.1,localhost' };
  let run = program;
  if (mac) {
    run = join(home, 'codex-here-only');
    writeFileSync(run, `#!/bin/sh\nexec /usr/bin/sandbox-exec -p '${HERE_ONLY}' '${program}' "$@"\n`);
    chmodSync(run, 0o755);
  }
  // What the adapter takes: the form of its `--version` is part of what is tried here.
  assert.ok(codex.tested!(execFileSync(program, ['--version'], { env, encoding: 'utf8' }).trim().split('\n')[0]!));
  const options = { program: run, env, home, cwd: join(home, 'cwd') };
  const renew = (changes: Partial<Renewal> = {}) => renewCodex({ ...options, signal: AbortSignal.timeout(90_000), ...changes });
  const saved = () => JSON.parse(readFileSync(file, 'utf8')).tokens.refresh_token as string;
  return { state, address, home, env, options, renew, saved };
}

describe('the real codex and its sign-in', { skip: (!(linux || mac) || !program) && 'only with FACTORY_CODEX' }, () => {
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

  // Inside a step: the command and the files as the worker makes them; on macOS in our sandbox too. (The Linux
  // one has no way to a server of this computer.)
  async function step(t: TestContext, w: Awaited<ReturnType<typeof pretend>>, { renewing = false } = {}) {
    const stateDir = tempDir(t), cwd = join(w.home, 'cwd');
    const call = codex.prepare({ mode: 'build', model: null, provider: null, key: null, stateDir, home: w.home, worktree: cwd, marker: 'm', program, port: null });
    for (const [name, text] of Object.entries(call.files)) put(stateDir, { [name]: text });
    mkdirSync(join(stateDir, 'home'));
    let command = [...call.command.slice(0, -1), '-c', `chatgpt_base_url="${w.address}/backend-api/"`, '-c', `openai_base_url="${w.address}/v1"`, '-'];
    const env: Record<string, string> = { ...w.env, ...call.env };
    if (renewing) delete env.CODEX_REFRESH_TOKEN_URL_OVERRIDE;
    if (mac) {
      const shown = call.shown!.map(({ at, file }) => ({ from: file, at: join(stateDir, at) }));
      for (const { from, at } of shown) symlinkSync(from, at);
      env.HOME = join(stateDir, 'home');
      env.TMPDIR = stateDir;
      command = sandboxed(command, { writable: [stateDir, cwd], readable: programFolders([program, node], homedir()), shown, network: 'internet', loopbackPort: Number(new URL(w.address).port) });
    } else env.CODEX_HOME = w.env.CODEX_HOME;
    const child = spawn(command[0]!, command.slice(1), { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], detached: true });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stdin.end('say hi');
    const limit = setTimeout(() => process.kill(-child.pid!, 'SIGKILL'), 90_000);
    await once(child, 'close');
    clearTimeout(limit);
    return output;
  }

  for (const [name, expires] of [['that ran out', -60], ['about to run out', 60], ['still good, but refused', 864_000]] as const) {
    test(`inside a step, a sign-in ${name}, a link to elsewhere: read, never renewed`, async (t) => {
      const w = await pretend(t, expires);
      const file = join(w.home, '.codex/auth.json');
      mkdirSync(join(w.home, 'kept'));
      renameSync(file, join(w.home, 'kept/sign-in.json'));
      symlinkSync(join(w.home, 'kept/sign-in.json'), file);
      const before = readFileSync(file, 'utf8');
      const output = await step(t, w);
      assert.match(codex.read(output).error!, /sign-in ran out or was refused during this step/, output);
      assert.ok(w.state.bearers.includes(`Bearer ${JSON.parse(before).tokens.access_token}`), 'it read the sign-in');
      assert.deepEqual([w.state.sent, readFileSync(file, 'utf8')], [[], before]);
      assert.deepEqual(w.state.proxied.filter((host) => host.startsWith('auth.')), []);
    });
  }

  test('signed in with an API key of its own: nothing to renew, and the step uses the key', async (t) => {
    const w = await pretend(t, 60);
    const file = join(w.home, '.codex/auth.json');
    const before = JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-invented-0000' });
    writeFileSync(file, before);
    assert.equal(await w.renew(), null);
    const output = await step(t, w);
    assert.ok(w.state.bearers.includes('Bearer sk-invented-0000'), output);
    assert.deepEqual([w.state.sent, readFileSync(file, 'utf8')], [[], before]);
    assert.deepEqual(w.state.proxied.filter((host) => host.startsWith('auth.')), []);
  });

  test('the sign-in server would be seen: with renewing left open, codex goes to it', async (t) => {
    const w = await pretend(t, -60);
    await step(t, w, { renewing: true });
    assert.ok(w.state.proxied.includes('auth.openai.com:443'), w.state.proxied.join(' '));
  });
});
