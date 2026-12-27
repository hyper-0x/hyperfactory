// Letting codex renew its sign-in before a stage (connections/codex-renewal.ts), with a stand-in for codex.
// What the real one does is tried in codex-real.test.ts.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { renewCodex, type Renewal } from '../src/connections/codex-renewal.ts';
import { cleanup, eventually, linux, mac, node, put, tempDir } from './helpers.ts';
import { workshop, type Behaviour } from './tools.ts';

const signInFile = '.codex/auth.json';

function shop(t: TestContext, behaviour: Behaviour = {}) {
  const w = workshop(t, { tools: ['claude', 'codex', 'opencode', 'pi'] });
  put(w.home, { [signInFile]: 'SIGN-IN' });
  w.behave(behaviour);
  const options = {
    program: join(w.bin, 'codex'), env: { PATH: '/usr/bin:/bin', HOME: w.home }, home: w.home, cwd: w.work,
  };
  const renew = (changes: Partial<Renewal> = {}) => renewCodex({ ...options, signal: AbortSignal.timeout(60_000), ...changes });
  const started = (): any[] => (existsSync(join(w.bin, 'app.log')) ? readFileSync(join(w.bin, 'app.log'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  const order = () => started().flatMap((entry) => (entry.argv ? ['start'] : entry.end ? ['end'] : []));
  const inode = () => statSync(join(w.home, signInFile)).ino;
  return { ...w, options, renew, started, order, inode };
}
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

describe('letting codex renew its sign-in', { skip: !linux && !mac && 'macOS and Linux only' }, () => {
  test('codex is asked, never told to renew, with nothing of its own to start', async (t) => {
    const w = shop(t);
    const before = w.inode();
    assert.equal(await w.renew(), null);
    assert.notEqual(w.inode(), before);
    const [start, asked] = w.started();
    assert.equal(start.argv[0], 'app-server');
    assert.deepEqual(asked.asked, ['account/read', { refreshToken: false }]);
    for (const setting of ['model_provider="openai"', 'features.plugins=false', 'otel.exporter="none"', 'otel.trace_exporter="none"', 'otel.metrics_exporter="none"', 'chatgpt_base_url="http://127.0.0.1:9/backend-api/"', 'openai_base_url="http://127.0.0.1:9/v1"']) assert.ok(start.argv.includes(setting), setting);
    assert.ok(start.env.includes('CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED'));
    assert.equal(alive(start.pid), false, 'it has ended');
  });

  test('codex does not say whether it renewed or could not: the stage goes on, and tells', async (t) => {
    const w = shop(t, { renew: 'fails' });
    assert.equal(await w.renew(), null);
  });

  test('a codex that could not save a new sign-in is not started', async (t) => {
    const w = shop(t);
    const folder = join(w.home, '.codex');
    const file = join(w.home, signInFile);
    assert.match((await w.renew({ room: Number.MAX_SAFE_INTEGER }))!, /could not save .*nothing was sent/);
    linkSync(file, join(w.home, 'second-name'));
    assert.match((await w.renew())!, /could not save/);
    rmSync(join(w.home, 'second-name'));
    for (const [path, mode, back] of [[file, 0o400, 0o600], [folder, 0o500, 0o700]] as const) {
      chmodSync(path, mode);
      assert.match((await w.renew())!, /could not save/, path);
      chmodSync(path, back);
    }
    // Codex opens these only after the token is spent: one left by "sudo codex" would lose the sign-in.
    for (const lock of ['auth.lock', 'auth.json.lock'].map((name) => join(folder, name))) {
      put(folder, { [lock.slice(folder.length + 1)]: '' });
      chmodSync(lock, 0o400);
      assert.match((await w.renew())!, /could not save .*lock files/, lock);
      rmSync(lock);
      mkdirSync(lock);
      assert.match((await w.renew())!, /could not save/, lock);
      rmSync(lock, { recursive: true });
      symlinkSync('/etc/hosts', lock);
      assert.match((await w.renew())!, /could not save/, lock);
      rmSync(lock);
    }
    assert.deepEqual(w.started(), []);
    put(folder, { 'auth.lock': '', 'auth.json.lock': '' });
    assert.equal(await w.renew(), null);
    rmSync(join(w.bin, 'app.log'));
    rmSync(file);
    assert.match((await w.renew())!, /no sign-in file .*keyring.*cli_auth_credentials_store = "file"/);
    mkdirSync(file);
    assert.match((await w.renew())!, /not lead to a plain file/);
    rmSync(file, { recursive: true });
    symlinkSync('/etc/hosts', file);
    assert.match((await w.renew())!, /not lead to a plain file of yours/);
    assert.deepEqual(w.started(), []);
  });

  test('where auth.json is a link, the file it leads to and its folder are what count', async (t) => {
    const w = shop(t);
    put(w.home, { 'kept/real.json': 'SIGN-IN', 'kept/real.json.lock': '' });
    rmSync(join(w.home, signInFile));
    symlinkSync(join(w.home, 'kept/real.json'), join(w.home, signInFile));
    chmodSync(join(w.home, 'kept'), 0o500);
    assert.match((await w.renew())!, /could not save/);
    chmodSync(join(w.home, 'kept'), 0o700);
    // The second lock is beside the file, under the name codex gives it.
    chmodSync(join(w.home, 'kept/real.json.lock'), 0o400);
    assert.match((await w.renew())!, /could not save/);
    chmodSync(join(w.home, 'kept/real.json.lock'), 0o600);
    const before = statSync(join(w.home, 'kept/real.json')).ino;
    assert.equal(await w.renew(), null);
    assert.notEqual(statSync(join(w.home, 'kept/real.json')).ino, before);
  });

  test('a renewal that takes long is not cut: its input is closed, and it ends by itself', async (t) => {
    const w = shop(t, { renew: 'waits' });
    const before = w.inode();
    assert.equal(await w.renew({ within: 2000 }), null);
    assert.notEqual(w.inode(), before);
  });

  test('a codex that still does not end is killed, last of all, and the stage says so', async (t) => {
    const w = shop(t, { renew: 'hangs' });
    // The limits count from the start of codex, which a loaded computer may make slower than they are: then
    // longer ones, until it was there to be ended.
    for (let limit = 1500; !w.started().length; limit *= 4) {
      const before = performance.now();
      assert.match((await w.renew({ within: limit, grace: limit }))!, /was stopped.*Check the connection/);
      assert.ok(performance.now() - before >= 2 * limit, 'not before its input was closed, and the time after that');
    }
    await eventually('gone', 10_000, () => !alive(w.started()[0].pid));
  });

  test('one at a time; waiting for another can be cancelled', async (t) => {
    const w = shop(t, { renewMs: 700 });
    assert.deepEqual(await Promise.all([w.renew(), w.renew(), w.renew()]), [null, null, null]);
    assert.deepEqual(w.order(), ['start', 'end', 'start', 'end', 'start', 'end'], 'never two at once');

    const lock = join(w.home, '.cache/hyperfactory/codex-renewal.lock');
    const other = spawn(mac ? '/usr/bin/lockf' : '/usr/bin/flock', [...(mac ? ['-k'] : []), lock, 'sh', '-c', 'echo held; exec sleep 60'], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
    const ended = once(other, 'exit');
    const release = async () => {
      try { process.kill(-other.pid!, 'SIGKILL'); } catch {}
      await ended;
    };
    cleanup(t, release);
    await once(createInterface(other.stdout), 'line');
    const cancel = new AbortController();
    const cancelled = assert.rejects(w.renew({ signal: cancel.signal }));
    const waiting = w.renew();
    await sleep(1500);
    assert.equal(w.order().length, 6, 'not started while another holds the lock');
    cancel.abort();
    await cancelled;
    // And it is not waited for without end.
    assert.match((await w.renew({ wait: 500 }))!, /has not ended for 4 minutes and holds .*codex-renewal\.lock.*app-server/);
    await release();
    assert.equal(await waiting, null);
  });

  // The app kills the service 5 s after quitting: codex is not ended with it, and keeps the lock.
  test('the service is killed in the middle: codex finishes, and a new service waits for it', async (t) => {
    const w = shop(t, { renewHeld: true });
    const source = new URL('../src/connections/codex-renewal.ts', import.meta.url).href;
    const service = spawn(node, ['--input-type=module', '-e', `const { renewCodex } = await import(${JSON.stringify(source)}); await renewCodex({ ...${JSON.stringify(w.options)}, signal: AbortSignal.timeout(60000) });`], { stdio: ['ignore', 'ignore', 'inherit'] });
    const ended = once(service, 'exit');
    cleanup(t, async () => { service.kill('SIGKILL'); await ended; });
    await eventually('codex started', 60_000, () => w.started().length > 1);
    service.kill('SIGKILL');
    await ended;
    assert.equal(alive(w.started()[0].pid), true, 'codex goes on');
    const next = w.renew();
    await sleep(1500);
    assert.deepEqual(w.order(), ['start'], 'the new one waits');
    put(w.bin, { 'renew.go': '' });
    assert.equal(await next, null);
    // An end is noted after the new file is in place; the inode would not tell, as a freed one is used again.
    assert.deepEqual(w.order(), ['start', 'end', 'start', 'end']);
  });

  test('a process that codex starts and leaves does not keep the lock', async (t) => {
    const w = shop(t);
    const folder = tempDir(t);
    // It ends only once its child has left the group, which is ended with it.
    put(folder, { left: '', codex: `#!/bin/sh\nn=$(wc -l < ${folder}/left)\nperl -e 'use POSIX; POSIX::setsid(); open F, ">>", $ARGV[0]; print F "$$\\n"; close F; exec "sleep", 60' ${folder}/left >/dev/null 2>&1 </dev/null &\nwhile [ $(wc -l < ${folder}/left) -le $n ]; do sleep 0.05; done\n` });
    chmodSync(join(folder, 'codex'), 0o755);
    const left = () => readFileSync(join(folder, 'left'), 'utf8').split('\n').filter(Boolean).map(Number);
    cleanup(t, () => { for (const pid of left()) if (alive(pid)) process.kill(pid, 'SIGKILL'); });
    const renew = () => w.renew({ program: join(folder, 'codex'), signal: AbortSignal.timeout(30_000) });
    assert.equal(await renew(), null);
    assert.equal(await renew(), null);
    assert.equal(left().filter(alive).length, 2);
  });
});
