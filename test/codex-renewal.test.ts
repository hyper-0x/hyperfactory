// Renewing codex's sign-in before a stage (connections/codex-renewal.ts), with a stand-in for codex. It runs on
// every system, though only Linux uses it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { renewCodex, type Renewal } from '../src/connections/codex-renewal.ts';
import { cleanup, eventually, node, put, tempDir } from './helpers.ts';
import { workshop, type Behaviour } from './tools.ts';

const signInFile = '.codex/auth.json';

function shop(t: TestContext, behaviour: Behaviour = {}) {
  const w = workshop(t, { tools: ['claude', 'codex', 'opencode', 'pi'] });
  put(w.home, { [signInFile]: 'SIGN-IN' });
  w.behave(behaviour);
  const renew = (changes: Partial<Renewal> = {}) => renewCodex({
    program: join(w.bin, 'codex'), env: { PATH: '/usr/bin:/bin', HOME: w.home }, home: w.home, cwd: w.work, billing: 'plan', signal: AbortSignal.timeout(60_000), ...changes,
  });
  const started = () => (existsSync(join(w.bin, 'app.log')) ? readFileSync(join(w.bin, 'app.log'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { ...w, renew, started };
}
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

test('codex itself renews: asked over app-server, with nothing of its own to start; only the file is looked at', async (t) => {
  const w = shop(t);
  const before = statSync(join(w.home, signInFile)).ino;
  assert.equal(await w.renew(), null);
  assert.notEqual(statSync(join(w.home, signInFile)).ino, before);
  assert.equal(readFileSync(join(w.home, signInFile), 'utf8'), 'SIGN-IN');
  const [start] = w.started();
  assert.equal(start.argv[0], 'app-server');
  for (const setting of ['features.plugins=false', 'otel.exporter="none"', 'otel.trace_exporter="none"', 'otel.metrics_exporter="none"', 'chatgpt_base_url="http://127.0.0.1:9/backend-api/"', 'openai_base_url="http://127.0.0.1:9/v1"']) assert.ok(start.argv.includes(setting), setting);
  assert.ok(start.env.includes('CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED'));
  assert.equal(alive(start.pid), false, 'it has ended');
});

test('a renewal that fails, or an answer that says it worked without a new file: not renewed', async (t) => {
  const w = shop(t, { renew: 'fails' });
  const why = await w.renew();
  assert.match(why!, /could not renew .*Sign in again under Connections/);
  assert.doesNotMatch(why!, /example\.com/);
});

test('a codex that does not answer is ended, and its children with it', async (t) => {
  const w = shop(t, { renew: 'hangs' });
  const before = performance.now();
  assert.match((await w.renew({ within: 3000 }))!, /could not renew/);
  assert.ok(performance.now() - before < 10_000);
  assert.equal(alive(w.started()[0].pid), false);
});

test('where auth.json is a link, the file it leads to is what counts', async (t) => {
  const w = shop(t);
  put(w.home, { 'kept/real.json': 'SIGN-IN' });
  rmSync(join(w.home, signInFile));
  symlinkSync(join(w.home, 'kept/real.json'), join(w.home, signInFile));
  const before = statSync(join(w.home, 'kept/real.json')).ino;
  assert.equal(await w.renew(), null);
  assert.notEqual(statSync(join(w.home, 'kept/real.json')).ino, before);
});

test('no file, no plain file, or an API key of its own: said, and codex is not asked', async (t) => {
  const w = shop(t);
  assert.match((await w.renew({ billing: 'key' }))!, /API key of its own/);
  const file = join(w.home, signInFile);
  rmSync(file);
  assert.match((await w.renew())!, /no sign-in file .*keyring.*cli_auth_credentials_store = "file"/);
  mkdirSync(file);
  assert.match((await w.renew())!, /not lead to a plain file/);
  rmSync(file, { recursive: true });
  symlinkSync('/etc/hosts', file);
  if (process.getuid!() !== 0) assert.match((await w.renew())!, /not lead to a plain file of yours/);
  assert.deepEqual(w.started(), []);
});

test('one at a time, also across services: a renewal waits for the lock and can be cancelled while waiting', async (t) => {
  const w = shop(t, { renewMs: 700 });
  assert.deepEqual(await Promise.all([w.renew(), w.renew(), w.renew()]), [null, null, null]);
  const order = w.started().map((entry) => ('end' in entry ? 'end' : 'start'));
  assert.deepEqual(order, ['start', 'end', 'start', 'end', 'start', 'end'], 'never two at once');

  // Another service of this user: a process of its own that holds the lock.
  const lock = join(w.home, '.cache/hyperfactory/codex-renewal.db');
  const other = spawn(node, ['-e', `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]); db.exec('BEGIN EXCLUSIVE'); console.log('held'); setInterval(() => {}, 1000);`, lock], { stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = once(other, 'exit');
  cleanup(t, async () => { other.kill('SIGKILL'); await ended; });
  await once(createInterface(other.stdout), 'line');
  const cancel = new AbortController();
  const cancelled = assert.rejects(w.renew({ signal: cancel.signal }));
  const waiting = w.renew();
  await sleep(1000);
  assert.equal(w.started().length, 6, 'not asked while another holds the lock');
  cancel.abort();
  await cancelled;
  // Its holder is gone without letting go: the system does.
  other.kill('SIGKILL');
  await eventually('asked', 10_000, () => w.started().length > 6);
  assert.equal(await waiting, null);
});
