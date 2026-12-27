// Keys on Linux. The states that need a key store use a real GNOME Keyring in a D-Bus session and a home folder
// of the test's own, unlocked with an invented password: never the login one. The others use stand-ins.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, test, type TestContext } from 'node:test';
import { ConnectionsError, createConnections } from '../src/connections/connections.ts';
import { KeyStoreError, openSecretStore } from '../src/connections/secret-store.ts';
import { cleanup, eventually, linux, script, tempDir } from './helpers.ts';

const KEY = 'sk-FAKE-0123456789';
const OTHER = 'sk-FAKE-abcdefghij';

/** Fails with a sentence that matches, and never with the key in it. */
const says = (what: RegExp, saved = false) => (error: unknown) => {
  assert.ok(error instanceof KeyStoreError, String(error));
  assert.match(error.message, what);
  assert.doesNotMatch(error.message, /FAKE/);
  assert.equal(error.saved, saved);
  return true;
};

test('not installed: the package is named, and nothing is called saved or removed', async (t) => {
  const store = openSecretStore({ secretTool: join(tempDir(t), 'secret-tool'), cwd: '/' });
  for (const act of [() => store.read('openai'), () => store.has('openai'), () => store.save('openai', KEY), () => store.remove('openai')]) {
    await assert.rejects(act, says(/install the package libsecret-tools/));
  }
});

test('a tool that says all went well is not believed: every change is read back', async (t) => {
  const folder = tempDir(t);
  const log = join(folder, 'log');
  // Success for everything; `search` finds what the file `saved` says.
  const tool = script(join(folder, 'secret-tool'), `#!/bin/sh\necho "$@" >> '${log}'\ncat > /dev/null\n[ "$1" = search ] && cat '${folder}/saved' 2>/dev/null\nexit 0\n`);
  const store = openSecretStore({ secretTool: tool, cwd: folder });
  await assert.rejects(() => store.save('openai', KEY), says(/could not be saved/));
  script(join(folder, 'saved'), `[/1]\nlabel = x\nsecret = ${OTHER}\n`);
  await assert.rejects(() => store.save('openai', KEY), says(/could not be saved/));
  await assert.rejects(() => store.remove('openai'), says(/could not be removed/));
  await store.save('openai', OTHER);
  script(join(folder, 'saved'), '[/1]\nlabel = x\n');
  await assert.rejects(() => store.remove('openai'), says(/locked/, true));
  assert.doesNotMatch(readFileSync(log, 'utf8'), /FAKE/, 'the key is in no argument');
  assert.match(readFileSync(log, 'utf8'), /^store --label=Hyperfactory: openai API key service factory-app provider openai$/m);
});

describe('with GNOME Keyring', { skip: !linux && 'Linux only' }, () => {
  /** A bus and a key store of this test alone; the service's variables point at it. */
  async function session(t: TestContext) {
    const home = tempDir(t);
    const env = { ...process.env, HOME: home, XDG_DATA_HOME: join(home, 'data'), XDG_RUNTIME_DIR: home };
    const children: ChildProcess[] = [];
    cleanup(t, async () => {
      for (const child of children.reverse()) {
        const ended = once(child, 'exit');
        try { process.kill(-child.pid!, 'SIGKILL'); } catch { continue; }
        await ended;
      }
    });
    const bus = spawn('dbus-run-session', ['--', 'sh', '-c', 'echo "$DBUS_SESSION_BUS_ADDRESS"; exec sleep 600'], { env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    children.push(bus);
    const [address] = await once(createInterface(bus.stdout!), 'line');
    const before = process.env.DBUS_SESSION_BUS_ADDRESS;
    process.env.DBUS_SESSION_BUS_ADDRESS = address;
    cleanup(t, () => { if (before === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS; else process.env.DBUS_SESSION_BUS_ADDRESS = before; });
    const busEnv = { ...env, DBUS_SESSION_BUS_ADDRESS: address as string };
    const gdbus = (...args: string[]) => execFileSync('gdbus', ['call', '--session', '-d', 'org.freedesktop.secrets', ...args], { env: busEnv, encoding: 'utf8' });
    const daemon = spawn('gnome-keyring-daemon', ['--unlock', '--foreground', '--components=secrets'], { env: busEnv, detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
    children.push(daemon);
    daemon.stdin!.end('invented-password');
    const locked = () => gdbus('-o', '/org/freedesktop/secrets/aliases/default', '-m', 'org.freedesktop.DBus.Properties.Get', 'org.freedesktop.Secret.Collection', 'Locked');
    await eventually('the key ring is open', 30_000, () => {
      try { return locked().includes('false'); } catch { return false; }
    });
    const lock = () => {
      gdbus('-o', '/org/freedesktop/secrets', '-m', 'org.freedesktop.Secret.Service.Lock', "['/org/freedesktop/secrets/collection/login']");
      assert.match(locked(), /true/);
    };
    return { home, lock, store: openSecretStore({ secretTool: '/usr/bin/secret-tool', cwd: home }) };
  }

  test('save, read and remove, each provider its own', async (t) => {
    const { store } = await session(t);
    assert.deepEqual([await store.has('openai'), await store.read('openai')], [false, null]);
    await store.remove('openai');
    await store.save('openai', OTHER);
    await store.save('openai', KEY);
    assert.deepEqual([await store.has('openai'), await store.read('openai'), await store.read('anthropic')], [true, KEY, null]);
    await store.remove('openai');
    assert.equal(await store.read('openai'), null);
  });

  test('a locked store never looks like no key, and nothing is called saved or removed', async (t) => {
    const { home, lock, store } = await session(t);
    await store.save('openai', KEY);
    lock();
    for (const act of [() => store.read('openai'), () => store.has('openai'), () => store.remove('openai')]) await assert.rejects(act, says(/locked/, true));
    await assert.rejects(() => store.save('openai', OTHER), says(/locked/, true));
    await assert.rejects(() => store.save('anthropic', KEY), says(/locked/));
    const connections = createConnections({ dataDir: join(home, 'data-of-ours'), home, path: '' });
    const openai = (await connections.list()).providers.find((p) => p.id === 'openai')!;
    assert.deepEqual([openai.hasKey, /locked/.test(openai.problem!)], [true, true]);
    await assert.rejects(() => connections.deleteKey('openai'), (error) => error instanceof ConnectionsError && error.status === 409 && /locked/.test(error.message));
  });

  test('no key store to reach: said so, not "no key"', async (t) => {
    const { home, store } = await session(t);
    process.env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${join(home, 'nobody')}`;
    for (const act of [() => store.read('openai'), () => store.save('openai', KEY), () => store.remove('openai')]) await assert.rejects(act, says(/No key store answers/));
    const connections = createConnections({ dataDir: join(home, 'data-of-ours'), home, path: '' });
    for (const provider of (await connections.list()).providers) assert.match(provider.problem!, /No key store answers/);
  });
});
