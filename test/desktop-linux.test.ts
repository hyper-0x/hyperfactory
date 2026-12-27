// Linux: what the desktop's variables must reach, and what they must not.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { DESKTOP } from '../src/connections/signin.ts';
import { makeFactory } from './factory.ts';
import { cleanup, eventually, initRepo, linux, makeConfig, node, put, script, sh, tempDir } from './helpers.ts';
import { keyring } from './keyring.ts';
import { keyed, KEY, seenIn, workshop } from './tools.ts';

test('the service as the app starts it: saves, reads and removes a key, and opens a terminal for a sign-in', { skip: !linux && 'Linux only' }, async (t) => {
  const { home, env: desktop } = await keyring(t);
  const root = tempDir(t);
  const bin = join(root, 'bin');
  script(join(bin, 'claude'), `#!/bin/sh\n[ "$1" = --version ] && { echo 1.0; exit 0; }\n[ "$2" = status ] && { echo '{"loggedIn":false}'; exit 0; }\necho "$@" > '${root}/signed-in'\n`);
  script(join(bin, 'xdg-terminal-exec'), `#!/bin/sh\n/usr/bin/env > '${root}/terminal-env'\nexec "$@" < /dev/null\n`);
  put(root, { 'config.json': JSON.stringify(makeConfig(initRepo(join(root, 'repo')))) });
  // The app's own short environment, and one variable the service must drop on the way, as from a shell.
  const env = {
    PATH: `${bin}:/usr/bin:/bin`, HOME: home, USER: process.env.USER ?? 'u', TMPDIR: process.env.TMPDIR ?? '/tmp', PORT: '0', UNRELATED: 'x',
    DBUS_SESSION_BUS_ADDRESS: desktop.DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR: home, DISPLAY: ':7', XAUTHORITY: join(home, 'xauthority'),
    FACTORY_CONFIG: join(root, 'config.json'), FACTORY_DATA: join(root, 'data'),
  };
  const child = spawn(node, [join(import.meta.dirname, '../src/main.ts')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = once(child, 'exit');
  cleanup(t, async () => { child.kill('SIGKILL'); await ended; });
  const [ready] = await once(createInterface(child.stdout), 'line', { signal: AbortSignal.timeout(60_000) });
  const { url, token } = JSON.parse(ready) as { url: string; token: string };
  const call = async (path: string, body?: unknown) => {
    const reply = await fetch(url + path, { headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
    const json = (await reply.json()) as { providers?: { id: string; hasKey: boolean; problem?: string }[]; error?: string };
    assert.ok(reply.ok, `${path}: ${reply.status} ${json.error}`);
    return json;
  };
  const openai = async () => (await call('/api/connections')).providers!.find((p) => p.id === 'openai')!;
  const stored = () => execFileSync('/usr/bin/secret-tool', ['search', '--all', 'service', 'factory-app', 'provider', 'openai'], { env: desktop, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

  await call('/api/connections/keys', { provider: 'openai', key: 'sk-FAKE-0123456789' });
  assert.deepEqual([(await openai()).hasKey, (await openai()).problem], [true, undefined]);
  assert.match(stored(), /^secret = sk-FAKE-0123456789$/m);
  await call('/api/connections/keys/delete', { provider: 'openai' });
  assert.equal((await openai()).hasKey, false);
  assert.doesNotMatch(stored(), /secret = /);

  await call('/api/connections/sign-in', { tool: 'claude' });
  await eventually('signed in', 20_000, () => existsSync(join(root, 'signed-in')));
  assert.equal(readFileSync(join(root, 'signed-in'), 'utf8'), 'auth login\n');
  const given = readFileSync(join(root, 'terminal-env'), 'utf8');
  for (const name of ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'DISPLAY', 'XAUTHORITY']) assert.ok(given.includes(`${name}=${env[name as keyof typeof env]}\n`), name);
  assert.doesNotMatch(given, /UNRELATED/);
});

test('no check and no agent is handed them', { skip: !linux && 'Linux only' }, async (t) => {
  const w = workshop(t, { keychain: true, env: Object.fromEntries(DESKTOP.map((name) => [name, `desktop-${name}`])) });
  const without = (names: string[], what: string) => assert.deepEqual(names.filter((name) => DESKTOP.includes(name)), [], what);
  // Claude Code, outside our sandbox, and each wrapped tool inside it.
  await w.choose('claude');
  without(seenIn((await w.build()).log).env, 'claude');
  for (const [tool, provider] of keyed) {
    await w.connections.saveKey(provider, KEY);
    await w.withKey(tool, provider);
    without(seenIn((await w.build()).log).env, tool);
  }
  const f = makeFactory(t, { config: { checks: [sh('env', 'env')] } });
  const run = await f.go();
  const done = f.store.events(run.id).map((e) => e.event).find((e) => e.type === 'checks_done')!;
  const printed = done.results[0]!.log;
  assert.match(printed, /^PATH=/m);
  without(printed.split('\n').map((line) => line.split('=')[0]!), 'a check');
});
