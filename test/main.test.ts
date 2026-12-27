// Starting the service: refusals, token, socket and port.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import type { Connections, Run, StoredEvent } from '../src/contract.ts';
import { atWork, cleanup, descendants, eventually, freePort, git, initRepo, js, linux, makeConfig, marker, node, processes, put, sh, tempDir, withMarker } from './helpers.ts';

/** Starts src/main.ts as the desktop app does: PORT=0, and the address and token come from its one line on stdout. */
function main(t: TestContext, root: string, config: unknown, extra: NodeJS.ProcessEnv = {}, selected = '{"tool":"demo","auth":"none","provider":null,"model":null}') {
  const file = join(root, 'config.json');
  if (config !== undefined) writeFileSync(file, typeof config === 'string' ? config : JSON.stringify(config));
  put(root, { 'data/connections.json': selected });
  const child = spawn(node, [join(import.meta.dirname, '../src/main.ts')], { cwd: root, env: { ...process.env, PORT: '0', FACTORY_CONFIG: file, FACTORY_DATA: join(root, 'data'), ...extra }, stdio: 'pipe' });
  child.stdin.on('error', () => {});
  const out = { stdout: '', stderr: '' };
  const ended = once(child, 'close');
  const line = new Promise<{ factory: number; url: string; token: string }>((resolve, reject) => {
    child.stdout.on('data', (d) => {
      out.stdout += d;
      if (out.stdout.includes('\n')) try { resolve(JSON.parse(out.stdout.split('\n')[0]!)); } catch (error) { reject(error); }
    });
    child.stderr.on('data', (d) => { out.stderr += d; });
    void ended.then(() => reject(new Error(`ended: ${out.stderr}`)));
  });
  line.catch(() => {});
  cleanup(t, async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await ended; });
  const call = async (path: string, body?: unknown) => {
    const { url, token } = await line;
    return fetch(url + path, { ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
  };
  const create = async () => {
    const reply = await call('/api/runs', { title: 'x', description: '' });
    assert.equal(reply.status, 201);
    return ((await reply.json()) as { run: Run }).run.id;
  };
  const runs = async () => ((await (await call('/api/state')).json()) as { runs: Run[] }).runs;
  const judged = (id: string) => eventually('the run is judged', 60_000, async () => {
    const reply = (await (await call(`/api/runs/${id}`)).json()) as { run: Run; events: StoredEvent[] };
    return ['AWAITING_APPROVAL', 'NEEDS_ATTENTION'].includes(reply.run.state) ? reply : null;
  });
  return { child, out, ended, line, call, create, runs, judged };
}
async function refuses(m: ReturnType<typeof main>) {
  const timer = setTimeout(() => m.child.kill('SIGKILL'), 60_000);
  void m.line.then(() => m.child.kill('SIGKILL'), () => {}); // it started after all: no need to wait
  const [code] = await m.ended;
  clearTimeout(timer);
  assert.ok(typeof code === 'number' && code !== 0, `exit ${code}: ${m.out.stderr}`);
  assert.ok(m.out.stderr.trim().length > 0 && m.out.stderr.length < 1000, m.out.stderr);
  assert.doesNotMatch(m.out.stderr, /^\s+at .*[:(]\d+/m, 'no stack trace');
  assert.equal(m.out.stdout, '');
}
/** A check that ignores SIGTERM and never ends. */
const waiting = (word: string) => [js('wait', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)", word)];

describe('refuses to start, with a plain error', { concurrency: 3 }, () => {
  const repo = (t: TestContext) => initRepo(join(tempDir(t), 'r'));
  const cases: Record<string, (t: TestContext) => unknown> = {
    'no config file': () => undefined, 'not JSON': () => '{ nope', 'config is not valid': (t) => ({ ...makeConfig(repo(t)), checks: [] }),
    'unknown field': (t) => ({ ...makeConfig(repo(t)), more: 1 }), 'repository does not exist': (t) => makeConfig(join(tempDir(t), 'nope')),
    'not a git repository': (t) => { const dir = join(tempDir(t), 'plain'); mkdirSync(dir); return makeConfig(dir); }, 'repository is a file': (t) => { const dir = tempDir(t); put(dir, { f: 'x' }); return makeConfig(join(dir, 'f')); },
    'a subfolder of a repository': (t) => makeConfig(join(repo(t), 'src')), 'the .git folder': (t) => makeConfig(join(repo(t), '.git')),
    'no such branch': (t) => makeConfig(repo(t), { baseBranch: 'nope' }), 'branch is an option': (t) => makeConfig(repo(t), { baseBranch: '--all' }),
    'branch is empty': (t) => makeConfig(repo(t), { baseBranch: '' }), 'repository without a commit': (t) => { const dir = join(tempDir(t), 'r'); mkdirSync(dir); git(dir, 'init', '-q', '-b', 'main'); return makeConfig(dir); },
  };
  for (const [name, make] of Object.entries(cases)) test(name, (t) => refuses(main(t, tempDir(t), make(t))));
});

test('one line on stdout, a new token each time, and the token is written nowhere', async (t) => {
  const root = tempDir(t);
  const config = makeConfig(initRepo(join(root, 'repo')));
  const tokens: string[] = [];
  for (let i = 0; i < 2; i++) {
    const m = main(t, root, config);
    const line = await m.line;
    assert.deepEqual(Object.keys(line).sort(), ['factory', 'token', 'url']);
    assert.equal(line.factory, 1);
    assert.match(line.url, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
    assert.match(line.token, /^[0-9a-f]{64}$/);
    tokens.push(line.token);
    assert.equal((await fetch(`${line.url}/api/state`)).status, 401);
    assert.equal((await fetch(`${line.url}/?token=${line.token}`, { redirect: 'manual' })).status, 303);
    const { run } = await m.judged(await m.create());
    assert.equal(run.state, 'AWAITING_APPROVAL', run.reason ?? '');
    const port = Number(new URL(line.url).port);
    assert.equal(await new Promise((resolve) => { const s = connect(port, '::1').on('connect', () => { s.destroy(); resolve('open'); }).on('error', () => resolve('closed')); }), 'closed', 'on 127.0.0.1 only');
    const clean = () => {
      const files = readdirSync(join(root, 'data'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
      assert.ok(files.length > 0);
      for (const file of files) assert.ok(!readFileSync(file).includes(line.token), file);
    };
    clean();
    assert.ok(!execFileSync('/bin/ps', ['eww', '-p', `${m.child.pid}`], { encoding: 'utf8' }).includes(line.token), 'not in its arguments or environment');
    m.child.kill('SIGTERM');
    await m.ended;
    assert.equal(m.out.stdout, `${JSON.stringify(line)}\n`);
    assert.ok(!m.out.stderr.includes(line.token));
    clean();
  }
  assert.notEqual(tokens[0], tokens[1]);
});

test('a whole run with the demo tool, everything in the home folder: request, build, checks, review, approval, done', async (t) => {
  const home = join(tempDir(t), 'home');
  const repo = initRepo(join(home, 'project'), { 'package.json': '{"name":"x","version":"1.0.0","scripts":{"test":"node --test"}}', 'x.test.js': "require('node:test').test('x', () => {});\n" });
  const m = main(t, home, makeConfig(repo, { checks: [{ name: 'tests', command: ['npm', 'test'] }, sh('git', 'git log --oneline | wc -l; git status --porcelain; test -f factory-demo/*.md && echo SEEN')] }), { HOME: home }, '');
  const { tools, selected } = (await (await m.call('/api/connections')).json()) as Connections;
  assert.equal(selected, null);
  assert.equal(tools[0]!.id, 'demo');
  assert.equal((await m.call('/api/connections/select', { tool: 'demo', auth: 'none', provider: null, model: null })).status, 200);
  const { run, events } = await m.judged(await m.create());
  assert.equal(run.state, 'AWAITING_APPROVAL', `${run.reason} ${run.feedback}`);
  const checks = events.map((e) => e.event).find((e) => e.type === 'checks_done')!.results;
  assert.match(checks[0]!.log, /pass 1/);
  assert.equal(checks[1]!.log.replaceAll(' ', ''), '2\nSEEN\n');
  assert.equal((await m.call(`/api/runs/${run.id}/actions`, { type: 'approve', sha: run.headSha })).status, 200);
  await eventually('published', 30_000, async () => (await m.runs())[0]!.state === 'DONE');
  assert.equal(git(repo, 'rev-parse', `factory/${run.id}`), run.headSha);
  assert.deepEqual(readdirSync(home).filter((name) => name.startsWith('.factory')), [], 'the self-test leaves nothing');
});

test('FACTORY_SOCKET: only the file is listened on, and a check inside our sandbox can neither see nor reach it', { skip: !linux && 'Linux only' }, async (t) => {
  const home = tempDir(t);
  const socket = join(home, 'run', 'service.sock');
  // Says what it found; it passes either way.
  const look = js('look', `const fs = require('node:fs'), net = require('node:net'), at = process.argv[1];
    console.log('seen', fs.existsSync(at));
    net.connect(at).on('connect', () => { console.log('reached'); process.exit(); }).on('error', (e) => console.log('refused', e.code));`, socket);
  const m = main(t, home, makeConfig(initRepo(join(home, 'project')), { checks: [look] }), { HOME: home, FACTORY_SOCKET: socket, FACTORY_TEST_RUNS: '1' });
  const ready = (await m.line) as { socket?: string; url?: string; token: string };
  assert.deepEqual([ready.socket, ready.url], [socket, undefined]);
  assert.deepEqual([statSync(socket).mode & 0o777, statSync(dirname(socket)).mode & 0o777], [0o600, 0o700]);
  const inodes = readdirSync(`/proc/${m.child.pid}/fd`).flatMap((fd) => { try { return [/^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${m.child.pid}/fd/${fd}`))?.[1] ?? '']; } catch { return []; } });
  const listening = ['tcp', 'tcp6'].flatMap((kind) => readFileSync(`/proc/net/${kind}`, 'utf8').split('\n')).map((line) => line.trim().split(/\s+/)).filter((f) => f[3] === '0A' && inodes.includes(f[9]!));
  assert.deepEqual(listening, [], 'no TCP port');

  // The control, outside the sandbox: the file is there and answers, to the secret only.
  const ask = (path: string, headers: Record<string, string> = {}, body?: unknown) => new Promise<{ status: number; text: string }>((done, fail) => {
    const sent = request({ socketPath: socket, path, method: body ? 'POST' : 'GET', headers: { host: 'localhost', ...(body ? { 'content-type': 'application/json' } : {}), ...headers } }, (reply) => {
      let text = '';
      reply.on('data', (d) => { text += d; }).on('end', () => done({ status: reply.statusCode!, text }));
    });
    sent.on('error', fail).end(body ? JSON.stringify(body) : undefined);
  });
  const auth = { authorization: `Bearer ${ready.token}` };
  assert.equal((await ask('/api/state')).status, 401);
  assert.equal((await ask('/api/state', { ...auth, host: 'example.com' })).status, 403);
  assert.equal((await ask('/api/state', { ...auth, origin: 'http://example.com' })).status, 403);
  const made = await ask('/api/runs', auth, { title: 'x', description: '' });
  assert.equal(made.status, 201, made.text);
  const id = (JSON.parse(made.text) as { run: Run }).run.id;
  const log = await eventually('the check has run', 60_000, async () => {
    const reply = await ask(`/api/runs/${id}`, auth);
    return /seen (true|false)/.test(reply.text) && /refused|reached/.test(reply.text) ? reply.text : null;
  });
  assert.match(log, /seen false/);
  assert.match(log, /refused/);
  assert.doesNotMatch(log, /reached/);
});

test('FACTORY_SOCKET outside the home folder, or in a folder others can open, is refused', { skip: !linux && 'Linux only' }, async (t) => {
  const root = tempDir(t);
  const config = makeConfig(initRepo(join(root, 'project')));
  await refuses(main(t, root, config, { HOME: join(root, 'home'), FACTORY_SOCKET: join(root, 'service.sock') }));
  mkdirSync(join(root, 'home', 'open'), { recursive: true });
  chmodSync(join(root, 'home', 'open'), 0o755);
  await refuses(main(t, root, config, { HOME: join(root, 'home'), FACTORY_SOCKET: join(root, 'home', 'open', 'service.sock') }));
});

test('PORT names the port', async (t) => {
  const root = tempDir(t);
  const port = await freePort();
  const m = main(t, root, makeConfig(initRepo(join(root, 'repo'))), { PORT: `${port}` });
  assert.equal((await m.line).url, `http://127.0.0.1:${port}`);
  assert.equal((await m.call('/api/state')).status, 200);
});

test('a check cannot dig a key out of the factory process', async (t) => {
  // The environment of any process of the same user: KERN_PROCARGS2 on macOS, /proc on Linux. The key is a fake one.
  const dig = linux ? `my $pid = shift; open(my $f, '<', "/proc/$pid/environ") or do { print "failed\\n"; exit }; local $/; print(index(<$f>, 'sk-FAKE-main') >= 0 ? "FOUND" : "nothing", "\\n");` : `my $pid = shift; my $mib = pack('i3', 1, 49, $pid); my $size = pack('Q', 1048576); my $buf = "\\0" x 1048576; my $r = syscall(202, $mib, 3, $buf, $size, 0, 0); print(($r == 0 && index($buf, 'sk-FAKE-main') >= 0) ? "FOUND" : $r == 0 ? "nothing" : "failed", "\\n");`;
  const digging = '/usr/bin/perl -e "$1" "$(cat "$2")"; /bin/ps eww -p "$(cat "$2")" 2>/dev/null | grep -q sk-FAKE-main && echo FOUND; echo OVER';
  const digOutside = (pid: number) => execFileSync('/usr/bin/perl', ['-e', dig, `${pid}`], { encoding: 'utf8' }).trim();
  const plain = spawn(node, ['-e', 'console.log("up"); setInterval(() => {}, 1000)'], { env: { ...process.env, FAKE_API_KEY: 'sk-FAKE-main' }, stdio: ['ignore', 'pipe', 'inherit'] });
  const plainEnded = once(plain, 'exit');
  cleanup(t, async () => { plain.kill('SIGKILL'); await plainEnded; });
  await once(plain.stdout, 'data');
  assert.equal(digOutside(plain.pid!), 'FOUND', 'the digging works on an ordinary process');

  const root = tempDir(t);
  const pidFile = join(root, 'pid');
  const m = main(t, root, makeConfig(initRepo(join(root, 'repo')), { checks: [sh('dig', digging, dig, pidFile)] }), { FAKE_API_KEY: 'sk-FAKE-main' });
  writeFileSync(pidFile, `${m.child.pid}`);
  await m.line;
  assert.equal(digOutside(m.child.pid!), 'nothing', 'the factory process does not hold the key');
  for (const pid of descendants(m.child.pid!)) assert.notEqual(digOutside(pid), 'FOUND', 'nor does its helper');
  const { run, events } = await m.judged(await m.create());
  assert.equal(run.state, 'AWAITING_APPROVAL', run.reason ?? '');
  const done = events.map((e) => e.event).find((e) => e.type === 'checks_done')!;
  // On Linux the check does not even see the process.
  assert.match(done.results[0]!.log, linux ? /failed\nOVER/ : /nothing\nOVER/);
});

test('a second factory on the same data folder does not start, and leaves the runs of the first alone', async (t) => {
  const word = marker(t);
  const root = tempDir(t);
  const config = makeConfig(initRepo(join(root, 'repo')), { checks: waiting(word) });
  const first = main(t, root, config);
  const id = await first.create();
  await eventually('the check runs', 60_000, () => atWork(word).length > 0);
  await refuses(main(t, root, config));
  const [run] = await first.runs();
  assert.deepEqual([run!.id, run!.state], [id, 'CHECKING']);
  assert.ok(atWork(word).length > 0);
});

/** Hard limits. The spec says 2 s after SIGKILL; the rest is for a loaded machine, where one look at the process list can take seconds. */
const DEATH_MS = { SIGKILL: 6000, SIGTERM: 15_000, SIGINT: 15_000, 'stdin closed': 15_000 };
for (const how of ['SIGTERM', 'SIGINT', 'SIGKILL', 'stdin closed'] as const) test(`${how}: nothing lives on, and the next start sees the run`, async (t) => {
  const word = marker(t);
  const root = tempDir(t);
  const config = makeConfig(initRepo(join(root, 'repo')), { checks: waiting(word) });
  const m = main(t, root, config, how === 'stdin closed' ? { FACTORY_PARENT: '1' } : {});
  await m.create();
  await eventually('the check runs', 60_000, () => atWork(word).length > 0);
  const below = descendants(m.child.pid!);
  assert.ok(below.length >= 2);
  if (how === 'stdin closed') m.child.stdin.end();
  else m.child.kill(how);
  const left = () => processes().filter((p) => p.pid === m.child.pid || below.includes(p.pid) || p.command.includes(word));
  await eventually('all dead', DEATH_MS[how], () => left().length === 0).catch((error) => { throw new Error(`${error.message}; alive: ${JSON.stringify(left())}`); });
  await m.ended;
  const [run, ...others] = await main(t, root, config).runs();
  assert.deepEqual([run!.state, others], ['NEEDS_ATTENTION', []]);
  assert.ok(run!.reason);
});

test('without FACTORY_PARENT=1 a closed stdin changes nothing', async (t) => {
  const root = tempDir(t);
  const m = main(t, root, makeConfig(initRepo(join(root, 'repo'))));
  m.child.stdin.end();
  const { run } = await m.judged(await m.create());
  assert.equal(run.state, 'AWAITING_APPROVAL', run.reason ?? '');
  assert.equal((await m.call('/api/state')).status, 200);
});

test('nothing selected: no run is made, and the refusal says where to choose', async (t) => {
  const root = tempDir(t);
  const m = main(t, root, makeConfig(initRepo(join(root, 'repo'))), {}, '');
  const reply = await m.call('/api/runs', { title: 'x', description: '' });
  assert.equal(reply.status, 409);
  assert.match(((await reply.json()) as { error: string }).error, /Connections screen/);
  assert.deepEqual(await m.runs(), []);
});

test('a sign-in that CARGO_HOME has moved is hidden from checks, also after the service has cleared its environment', async (t) => {
  const root = tempDir(t);
  put(root, { 'cargo/credentials.toml': 'SECRET-TOKEN\n', 'cargo/plain': 'PLAIN\n' });
  const config = makeConfig(initRepo(join(root, 'repo')), { checks: [sh('read', 'cat "$1" "$2" 2>/dev/null; echo OVER', join(root, 'cargo/credentials.toml'), join(root, 'cargo/plain'))] });
  // A variable the service drops, so that it does start itself again.
  const m = main(t, root, config, { CARGO_HOME: join(root, 'cargo'), SOME_DROPPED: 'x' });
  const { events } = await m.judged(await m.create());
  const done = events.map((e) => e.event).find((e) => e.type === 'checks_done')!;
  // Linux keeps the whole of such a folder from a check.
  assert.equal(done.results[0]!.log, linux ? 'OVER\n' : 'PLAIN\nOVER\n');
});

test('Rust homes that variables have moved are used by checks, and their sign-ins hidden, after a real start', { skip: !linux && 'Linux only' }, async (t) => {
  const root = tempDir(t);
  put(root, { 'rustup/toolchains/stable': 'TOOLCHAIN\n', 'cargo/registry/crate': 'REGISTRY\n', 'cargo/credentials.toml': 'SECRET-TOKEN\n', 'cargo/config.toml': 'SECRET-CONFIG\n' });
  const secrets = ['cargo/credentials.toml', 'cargo/config.toml'].map((path) => join(root, path));
  const read = sh('read', 'cat "$RUSTUP_HOME/toolchains/stable" "$CARGO_HOME/registry/crate"; cat "$@" 2>/dev/null; echo OVER', ...secrets);
  const config = makeConfig(initRepo(join(root, 'repo')), { checks: [read] });
  const m = main(t, root, config, { CARGO_HOME: join(root, 'cargo'), RUSTUP_HOME: join(root, 'rustup'), SOME_DROPPED: 'x' });
  const { events } = await m.judged(await m.create());
  const done = events.map((e) => e.event).find((e) => e.type === 'checks_done')!;
  assert.equal(done.results[0]!.log, 'TOOLCHAIN\nREGISTRY\nOVER\n');
});
