// Linux: a D-Bus session and a GNOME Keyring of one test alone, in a home folder of its own and unlocked with an
// invented password: never the login one.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { TestContext } from 'node:test';
import { openSecretStore } from '../src/connections/secret-store.ts';
import { cleanup, eventually, tempDir } from './helpers.ts';

/** `env` reaches the bus, and so does this process until the test ends. */
export async function keyring(t: TestContext) {
  const home = tempDir(t);
  const base: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_RUNTIME_DIR: home };
  delete base.XDG_DATA_HOME;
  const children: ChildProcess[] = [];
  // The key ring's daemon ends with its bus.
  cleanup(t, async () => {
    for (const child of children) {
      const ended = once(child, 'exit');
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { continue; }
      await ended;
    }
  });
  const bus = spawn('dbus-run-session', ['--', 'sh', '-c', 'echo "$DBUS_SESSION_BUS_ADDRESS"; exec sleep 600'], { env: base, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  children.push(bus);
  const [address] = await once(createInterface(bus.stdout!), 'line');
  const before = process.env.DBUS_SESSION_BUS_ADDRESS;
  process.env.DBUS_SESSION_BUS_ADDRESS = address;
  cleanup(t, () => { if (before === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS; else process.env.DBUS_SESSION_BUS_ADDRESS = before; });
  const env: NodeJS.ProcessEnv = { ...base, DBUS_SESSION_BUS_ADDRESS: address as string };
  const gdbus = (...args: string[]) => execFileSync('gdbus', ['call', '--session', '-d', 'org.freedesktop.secrets', ...args], { env, encoding: 'utf8' });
  execFileSync('gnome-keyring-daemon', ['--unlock', '--components=secrets'], { env, input: 'invented-password', stdio: ['pipe', 'ignore', 'ignore'], timeout: 30_000 });
  const locked = () => gdbus('-o', '/org/freedesktop/secrets/aliases/default', '-m', 'org.freedesktop.DBus.Properties.Get', 'org.freedesktop.Secret.Collection', 'Locked');
  await eventually('the key ring is open', 30_000, () => {
    try { return locked().includes('false'); } catch { return false; }
  });
  const lock = () => {
    gdbus('-o', '/org/freedesktop/secrets', '-m', 'org.freedesktop.Secret.Service.Lock', "['/org/freedesktop/secrets/collection/login']");
    assert.match(locked(), /true/);
  };
  return { home, env, lock, store: openSecretStore({ secretTool: '/usr/bin/secret-tool', cwd: home }) };
}
