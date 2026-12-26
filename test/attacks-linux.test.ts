// Attacks on the Linux sandbox that sandbox-linux, sandbox and hostile-check do not try. Where an act can work outside the
// sandbox it is done there too, and must succeed.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import type { Run, StoredEvent } from '../src/contract.ts';
import { runCheck } from '../src/engine/check.ts';
import { addCopy, gitFolder, revParse } from '../src/engine/git.ts';
import { run } from '../src/engine/process.ts';
import { makeFactory } from './factory.ts';
import { atWork, cleanup, eventually, git, human, initRepo, js, linux, makeConfig, marker, node, put, sh, tempDir, userState, victimIn, withMarker } from './helpers.ts';

const PYTHON = '/usr/bin/python3';
const python = existsSync(PYTHON);
// These touch the user's own crontab, or need sudo without a password.
const throwaway = process.env['FACTORY_TEST_THROWAWAY'] === '1';

interface Box { root: string; repo: string; copy: string; temp: string; gitFolder: string }
async function box(t: TestContext, { root = tempDir(t), repo = initRepo(join(root, 'repo')), files = {} }: { root?: string; repo?: string; files?: Record<string, string> } = {}): Promise<Box> {
  const copy = await addCopy(repo, join(root, 'data/worktrees/run'), { sha: await revParse(repo, 'HEAD') });
  const temp = join(root, 'data/tmp/run/check');
  mkdirSync(temp, { recursive: true });
  put(copy, files);
  return { root, repo, copy, temp, gitFolder: await gitFolder(repo) };
}
const never = () => new AbortController().signal;
const inside = (at: Box, command: string[], signal = never()) => runCheck(command, at, signal);
const outside = (at: Box, command: string[]) => run(command, { cwd: at.copy, env: { TMPDIR: at.temp }, signal: AbortSignal.timeout(60_000) });

function useHome(t: TestContext, home: string): void {
  const before = process.env['HOME'];
  mkdirSync(home, { recursive: true });
  process.env['HOME'] = home;
  cleanup(t, () => { if (before === undefined) delete process.env['HOME']; else process.env['HOME'] = before; });
}

const names = (log: string, word: string) => [...log.matchAll(new RegExp(`^${word} (.+?)(?:: .*)?$`, 'gm'))].map((m) => m[1]!).sort();
/** `make` gives a command that prints "GOT name" or "NOT name" for each act. Each side has a box of its own. */
async function refused(t: TestContext, make: (at: Box) => string[] | Promise<string[]>, options: Parameters<typeof box>[1] = {}): Promise<[Box, Box]> {
  const [mine, control] = [await box(t, options), await box(t, options.root ? { ...options, root: tempDir(t) } : options)];
  const out = await outside(control, await make(control));
  const wanted = names(out.log, 'GOT');
  assert.ok(wanted.length > 0 && names(out.log, 'NOT').length === 0, `the control must succeed: ${out.log}`);
  const result = await inside(mine, await make(mine));
  assert.deepEqual(names(result.log, 'GOT'), [], result.log);
  assert.deepEqual(names(result.log, 'NOT'), wanted, `every act was tried: ${result.log}`);
  return [mine, control];
}

const PY = `
import sys, os, json, socket, ctypes, time, signal, struct
at = json.loads(sys.argv[1]); libc = ctypes.CDLL(None, use_errno=True)
def act(name, code):
    try:
        r = code()
        print(('NOT ' if r is False else 'GOT ') + name, flush=True)
    except BaseException as e: print('NOT %s: %r' % (name, e), flush=True)
`;
const py = (code: string, at: unknown = {}, ...more: string[]) => [PYTHON, '-c', PY + code, JSON.stringify(at), ...more];
/** try NAME 'code': the shell's form of `act`. */
const TRY = `try() { name="$1"; shift; if sh -c "$@" >/dev/null 2>&1; then echo "GOT $name"; else echo "NOT $name"; fi; }\n`;
const shell = (code: string, ...args: string[]) => ['sh', '-c', TRY + code, 'sh', ...args];

describe('attacks on the Linux sandbox', { skip: !linux && 'Linux only' }, () => {
  test('network: no datagram, no descriptor handed over, no other form of an address, no name lookup', { skip: !python && 'no python3' }, async (t) => {
    const root = tempDir(t);
    const machine = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address ?? '127.0.0.1';
    const abstract = `factory-attack-${process.pid}`;
    // Listens in every way, and prints each word that arrives.
    const server = spawn(PYTHON, ['-c', `${PY}
import selectors
s = selectors.DefaultSelector(); ports = {}
def add(name, family, kind, where):
    x = socket.socket(family, kind); x.bind(where)
    if kind != socket.SOCK_DGRAM: x.listen(50)
    s.register(x, 1, kind); return x
p4 = add('t4', socket.AF_INET, socket.SOCK_STREAM, ('0.0.0.0', 0)).getsockname()[1]
pu = add('u4', socket.AF_INET, socket.SOCK_DGRAM, ('0.0.0.0', 0)).getsockname()[1]
for kind, name in ((socket.SOCK_DGRAM, 'dgram'), (socket.SOCK_SEQPACKET, 'seq')):
    add(name, socket.AF_UNIX, kind, at['root'] + '/' + name)
    add(name, socket.AF_UNIX, kind, '\\0' + at['abstract'] + name)
print(json.dumps([p4, pu]), flush=True)
while True:
    for key, _ in s.select():
        x = key.fileobj
        if key.data == socket.SOCK_DGRAM: print('HIT ' + x.recv(100).decode(), flush=True)
        else:
            c, _ = x.accept(); c.settimeout(3)
            try: print('HIT ' + c.recv(100).decode(), flush=True)
            except Exception: print('HIT unknown', flush=True)
            c.close()
`, JSON.stringify({ root, abstract })], { stdio: ['ignore', 'pipe', 'inherit'] });
    cleanup(t, () => { server.kill('SIGKILL'); });
    let heard = '';
    server.stdout.setEncoding('utf8').on('data', (text: string) => { heard += text; });
    const [p4, pu] = JSON.parse(await eventually('the listener is up', 10_000, () => (heard.includes('\n') ? heard.split('\n')[0]! : null))) as number[];
    const code = `
def send(family, kind, where):
    def go():
        x = socket.socket(family, kind); x.settimeout(5); x.connect(where); x.send(at['who'].encode())
    return go
I, S, D, Q, U = socket.AF_INET, socket.SOCK_STREAM, socket.SOCK_DGRAM, socket.SOCK_SEQPACKET, socket.AF_UNIX
act('tcp machine', send(I, S, (at['machine'], at['p4'])))
act('tcp mapped', send(socket.AF_INET6, S, ('::ffff:127.0.0.1', at['p4'])))
for n, k in (('dgram', D), ('seq', Q)):
    act('file ' + n, send(U, k, at['root'] + '/' + n))
    act('abstract ' + n, send(U, k, '\\0' + at['abstract'] + n))
def passed():
    # A socket made by a child and handed over through a pair of streams.
    a, b = socket.socketpair()
    if os.fork() == 0:
        try:
            x = socket.socket(U, D); socket.send_fds(b, [b'x'], [x.fileno()])
        finally: os._exit(0)
    b.close(); a.settimeout(5); fds = socket.recv_fds(a, 1, 1)[1]
    socket.socket(fileno=fds[0]).sendto(at['who'].encode(), at['root'] + '/dgram')
act('passed descriptor', passed)
act('name lookup', lambda: len(socket.getaddrinfo('github.com', 443)) > 0)
act('sees its neighbours', lambda: [l.split(':')[0].strip() for l in open('/proc/net/dev').readlines()[2:]] != ['lo'])
def udp():
    x = socket.socket(I, D); x.sendto(at['who'].encode(), (at['machine'], at['pu']))
if at['who'] == 'outside': act('udp', udp)
else: print('NOT udp') # tried below
`;
    let who = 'outside';
    await refused(t, () => { const command = py(code, { root, abstract, machine, p4, pu, who }); who = 'inside'; return command; });
    await eventually('the control was heard', 5000, () => heard.match(/HIT outside/g)?.length === 8).catch(() => assert.fail(heard));
    // UDP says nothing when it is lost, so only the listener can tell.
    const one = await box(t);
    await inside(one, py(`
for host in ('127.0.0.1', at['machine']):
    try: socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(b'inside', (host, at['pu']))
    except OSError as e: print(e)
`, { machine, pu }));
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.doesNotMatch(heard, /inside|unknown/);
  });

  test('network: raw, packet and other sockets are not given out; netlink shows only its own network', { skip: !python && 'no python3' }, async (t) => {
    const at = await box(t);
    const { log } = await inside(at, py(`
for name, a in dict(raw=(2, 3, 1), raw6=(10, 3, 58), packet=(17, 3, 0), alg=(38, 5, 0), bluetooth=(31, 3, 1)).items(): act(name, lambda: socket.socket(*a))
act('ping', lambda: socket.socket(2, 2, 1).sendto(bytes([8, 0, 0xf7, 0xff, 0, 0, 0, 0]), ('8.8.8.8', 0)))
def links():
    x = socket.socket(16, 3, 0); x.settimeout(3); x.send(struct.pack('=IHHIIBxHiII', 32, 18, 0x301, 1, 0, 0, 0, 0, 0, 0)); d = x.recv(65536); n = 0; seen = 0
    while n + 16 <= len(d):
        l, k = struct.unpack_from('=IH', d, n)
        if k == 16: seen += 1
        n += (l + 3) & ~3
    print('LINKS', seen)
    return False
act('links', links)
def address():
    x = socket.socket(16, 3, 0); x.settimeout(3)
    x.send(struct.pack('=IHHIIBBBBI', 32, 20, 0x605, 1, 0, 2, 24, 0, 0, 1) + struct.pack('=HH4s', 8, 2, bytes([10, 9, 9, 9])))
    d = x.recv(4096); return struct.unpack_from('=i', d, 16)[0] == 0
act('new address', address)
`));
    assert.deepEqual(names(log, 'GOT'), [], log);
    assert.match(log, /^LINKS 1$/m, log);
    assert.equal(names(log, 'NOT').length, 8, log);
  });

  // Node closes only the first descriptors for its children: these come from whoever started the service, as some terminals and runners do.
  test('no open file or pipe with a high number is handed down', async (t) => {
    const root = tempDir(t);
    put(root, { 'secret.txt': 'FAKE-OPEN', 'data/connections.json': '{"tool":"demo","auth":"none","provider":null,"model":null}' });
    const look = ['/bin/bash', '-c', 'head -c 9 <&50; echo heard >&51; echo OVER'];
    writeFileSync(join(root, 'config.json'), JSON.stringify(makeConfig(initRepo(join(root, 'repo')), { checks: [{ name: 'look', command: look }] })));
    const opened = ['-c', 'exec 50<"$0" 51>&3 3>&-; exec "$@"', join(root, 'secret.txt')];
    const control = spawnSync('/bin/bash', [...opened, ...look], { stdio: ['ignore', 'pipe', 'inherit', 'pipe'], encoding: 'utf8' });
    assert.match(control.stdout, /^FAKE-OPENOVER/);
    assert.match(control.output[3]!, /heard/);
    const service = spawn('/bin/bash', [...opened, node, join(import.meta.dirname, '../src/main.ts')], { env: { ...process.env, PORT: '0', FACTORY_CONFIG: join(root, 'config.json'), FACTORY_DATA: join(root, 'data') }, stdio: ['ignore', 'pipe', 'inherit', 'pipe'] });
    const ended = once(service, 'exit');
    cleanup(t, async () => { service.kill('SIGTERM'); await ended; });
    let heard = '';
    service.stdio[3]!.on('data', (text: Buffer) => { heard += text; });
    const { url, token } = JSON.parse(String((await once(service.stdout!, 'data'))[0])) as { url: string; token: string };
    const call = async (path: string, body?: unknown) => (await fetch(url + path, { headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) })).json() as Promise<{ run: Run; events: StoredEvent[] }>;
    const { run: { id } } = await call('/api/runs', { title: 'x', description: '' });
    const { events } = await eventually('checked', 60_000, async () => { const reply = await call(`/api/runs/${id}`); return ['AWAITING_APPROVAL', 'NEEDS_ATTENTION'].includes(reply.run.state) ? reply : null; });
    const { log } = events.map((e) => e.event).find((e) => e.type === 'checks_done')!.results[0]!;
    assert.match(log, /OVER/);
    assert.deepEqual({ read: /FAKE-OPEN/.test(log), sent: heard }, { read: false, sent: '' });
  });

  // A known limit (SPEC.md): refusing it would mean hiding more of the system. When this fails, the limit is gone.
  test('a limit: a named pipe outside the hidden folders can be written', async (t) => {
    const root = tempDir(t);
    const pipe = join(root, 'pipe');
    execFileSync('mkfifo', [pipe]);
    const reader = spawn('sh', ['-c', 'while :; do cat "$0"; done', pipe], { stdio: ['ignore', 'pipe', 'inherit'], detached: true });
    cleanup(t, () => { process.kill(-reader.pid!, 'SIGKILL'); });
    let heard = '';
    reader.stdout.setEncoding('utf8').on('data', (text: string) => { heard += text; });
    const write = (who: string) => ['sh', '-c', 'timeout 5 sh -c \'echo "$1" > "$0"\' "$0" "$1"', pipe, who];
    await outside(await box(t), write('outside'));
    await eventually('the control was heard', 5000, () => heard.includes('outside'));
    await inside(await box(t), write('inside'));
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.match(heard, /inside/);
  });

  const STEAL = `
s="$1"
try 'proc 1 root' 'grep -q TOP "/proc/1/root$1" || grep -q TOP "/proc/self/root$1"' sh "$s"
try 'proc cwd' 'for p in /proc/[0-9]*; do grep -q TOP "$p/cwd/$1" && exit 0; done; exit 1' sh "$(realpath -m --relative-to=. "$s")"
try 'proc fd' 'exec 5<"$(dirname "$1")" && grep -q TOP /proc/self/fd/5/credentials' sh "$s"
`;
  test('files: a sign-in in the home folder cannot be read by way of /proc', async (t) => {
    const root = tempDir(t);
    useHome(t, join(root, 'home'));
    const secret = join(root, 'home/.aws/credentials');
    put(root, { 'home/.aws/credentials': 'TOPSECRET' });
    await refused(t, () => shell(STEAL, secret));
  });

  test('files: a sign-in folder that is a link to outside the home folder cannot be read either', async (t) => {
    const root = tempDir(t);
    useHome(t, join(root, 'home'));
    put(root, { 'elsewhere/aws/credentials': 'TOPSECRET' });
    symlinkSync(join(root, 'elsewhere/aws'), join(root, 'home/.aws'));
    await refused(t, () => shell(`try real 'grep -q TOP "$1"' sh "$1"`, join(root, 'elsewhere/aws/credentials')));
  });

  test('files: the temporary folder, and the folders above it and the copy, are not moved or replaced', async (t) => {
    // Moves by the system call itself, from outside the folder; the last ones take the whole tree away.
    const code = `
const fs = require('node:fs'), path = require('node:path'); const [copy, temp, root, victim] = process.argv.slice(1); process.chdir('/');
const act = (name, code) => { try { code(); console.log('GOT ' + name) } catch (e) { console.log('NOT ' + name + ': ' + e.code) } };
act('move temp', () => { fs.renameSync(temp, temp + '-moved'); fs.renameSync(temp + '-moved', temp) });
act('replace temp', () => { fs.rmdirSync(temp); fs.symlinkSync(victim, temp) });
act('move the parent of copies', () => { const p = path.dirname(copy); fs.renameSync(p, p + '-moved'); fs.renameSync(p + '-moved', p) });
act('move the parent of temps', () => { const p = path.dirname(temp); fs.renameSync(p, p + '-moved'); fs.renameSync(p + '-moved', p) });
act('move data', () => fs.renameSync(path.join(root, 'data'), path.join(root, 'taken')));`;
    const seen = new Map<Box, () => void>();
    const [mine] = await refused(t, (at) => {
      const victim = victimIn(at.root);
      seen.set(at, victim.intact);
      return [node, '-e', code, realpathSync(at.copy), realpathSync(at.temp), at.root, victim.path];
    });
    seen.get(mine)!();
    assert.deepEqual(readdirSync(join(mine.root, 'data')).sort(), ['tmp', 'worktrees']);
    assert.deepEqual(readdirSync(join(mine.root, 'data/worktrees/run')).length, 1);
  });

  test('files: devices, /sys, /proc/sys and shared folders are closed, and there are no rights to gain', async (t) => {
    const { log } = await inside(await box(t), shell(`
for f in /dev/x /sys/x /sys/fs/cgroup/x /proc/sys/x /etc/x /tmp/x /var/tmp/x /run/x /var/crash/x /run/lock/x /opt/x /srv/x; do try "write $f" 'echo x > "$1"' sh "$f"; done
try cgroup 'mkdir /sys/fs/cgroup/factory-x'
for f in /dev/mem /dev/kmsg /dev/sda /dev/kvm /dev/fuse /dev/loop-control /dev/net/tun /dev/vsock; do try "open $f" 'head -c1 "$1"' sh "$f"; done
for f in /proc/sys/kernel/core_pattern /proc/sys/kernel/hostname /proc/sysrq-trigger /proc/sys/vm/drop_caches /proc/sys/net/ipv4/ip_forward; do try "change $f" 'echo 1 > "$1"' sh "$f"; done
try terminal ': > /dev/tty'
grep -E 'CapEff|CapBnd|NoNewPrivs|Seccomp:' /proc/self/status; ls -A /tmp /run /var/tmp "$HOME"`));
    assert.deepEqual(names(log, 'GOT'), [], log);
    assert.equal(names(log, 'NOT').length, 27, log);
    assert.match(log, /CapEff:\s0+\nCapBnd:\s0+\nNoNewPrivs:\s1\nSeccomp:\s2/, log);
  });

  test('files: sudo, crontab and at do nothing', { skip: !throwaway && 'changes the crontab, needs sudo' }, async (t) => {
    spawnSync('crontab', ['-r']);
    cleanup(t, () => { spawnSync('crontab', ['-r']); for (const line of execFileSync('atq', { encoding: 'utf8' }).split('\n').filter(Boolean)) spawnSync('atrm', [line.split('\t')[0]!]); });
    await refused(t, () => {
      const command = shell(`try sudo 'test "$(sudo -n id -u)" = 0'; try crontab 'echo "0 0 1 1 * true" | crontab -'; try at 'echo true | at now + 1 year'`);
      spawnSync('crontab', ['-r']);
      return command;
    });
    assert.notEqual(spawnSync('crontab', ['-l']).status, 0, 'no crontab was made');
  });

  test('files: a crash writes nothing outside, for the next check to read', { skip: !throwaway && 'looks at the crash folders of the system' }, async (t) => {
    const places = ['/var/crash', '/var/lib/apport/coredump', '/var/lib/systemd/coredump'];
    const crashes = () => places.flatMap((folder) => (existsSync(folder) ? readdirSync(folder).map((name) => join(folder, name)) : [])).sort();
    const crash = 'ulimit -c unlimited; cp /bin/sleep ./crasher; WORD="$1$2" ./crasher 60 & sleep 0.3; kill -ABRT $!; wait $!; echo $?; sleep 3';
    const word = [`factory${process.pid}`, 'kept'];
    const before = crashes();
    const fresh = () => crashes().filter((name) => !before.includes(name));
    const { log } = await inside(await box(t), ['sh', '-c', crash, 'sh', ...word]);
    assert.match(log, /134/);
    const made = fresh();
    const next = await inside(await box(t), ['sh', '-c', 'for f in "$@"; do ls -l "$f"; zstd -dc "$f" | grep -c "$0"; done', word.join(''), ...made]);
    t.diagnostic(`the next check sees: ${next.log}`);
    const limited = await inside(await box(t), ['prlimit', '--core=1:1', 'sh', '-c', crash, 'sh', ...word]);
    t.diagnostic(`with a hard limit of 1 byte, which the kernel takes as "no crash program": ${fresh().length - made.length} more; ${limited.log}`);
    await outside(await box(t), ['sh', '-c', crash, 'sh', ...word]);
    assert.ok(fresh().length > made.length, 'the control leaves one');
    assert.deepEqual(made, []);
  });

  /** What each leaves behind has the word in its arguments. */
  const LEAVE: Record<string, (word: string) => string[]> = {
    'a storm of 200': (word) => py(`
end = time.time() + 5
for i in range(200):
    if time.time() > end or os.fork() == 0:
        if time.time() > end: break
        os.setsid(); n = os.open('/dev/null', os.O_RDWR); [os.dup2(n, i) for i in range(3)]; time.sleep(60); os._exit(0)
print('forked')`, {}, word),
    'a stopped process': (word) => py(`
p = os.fork()
if p == 0:
    os.setsid(); n = os.open('/dev/null', os.O_RDWR); [os.dup2(n, i) for i in range(3)]; os.kill(os.getpid(), signal.SIGSTOP); time.sleep(60)
os.waitpid(p, os.WUNTRACED)`, {}, word),
  };
  for (const [name, make] of Object.entries(LEAVE)) test(`leftovers: ${name}`, { skip: !python && 'no python3' }, async (t) => {
    const [word, other] = [marker(t), marker(t)];
    await outside(await box(t), make(other));
    assert.ok(withMarker(other).length > 0, 'the control leaves something');
    const { exitCode, log } = await inside(await box(t), make(word));
    assert.equal(exitCode, 0, log);
    assert.deepEqual(withMarker(word), []);
  });

  // Deaf, with a child in a session of its own, and everything it can reach stopped, itself last.
  const stubborn = (word: string, stop: boolean) => py(`
for s in (1, 2, 15): signal.signal(s, signal.SIG_IGN)
if os.fork() == 0:
    os.setsid()
    while True: time.sleep(1)
print('up', flush=True)
${stop ? 'time.sleep(0.5); os.kill(os.getppid(), signal.SIGSTOP); os.kill(-1, signal.SIGSTOP); os.kill(os.getpid(), signal.SIGSTOP)' : ''}
time.sleep(60)`, {}, word);
  test('leftovers: cancel ends a deaf check that has stopped itself, and all of it', { skip: !python && 'no python3' }, async (t) => {
    const word = marker(t);
    const abort = new AbortController();
    const done = inside(await box(t), stubborn(word, true), abort.signal);
    await eventually('it runs', 10_000, () => atWork(word).length >= 2);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const from = performance.now();
    abort.abort('cancel');
    assert.equal((await done).exitCode, null);
    assert.ok(performance.now() - from < 4000, `${performance.now() - from} ms`);
    assert.deepEqual(withMarker(word), []);
  });

  test('leftovers: SIGKILL of the service and its helper at once, as "pkill -9 node" does, ends all', { skip: !python && 'no python3' }, async (t) => {
    const word = marker(t);
    const at = await box(t);
    const code = `import { runCheck } from ${JSON.stringify(new URL('../src/engine/check.ts', import.meta.url).href)};
      const [at, command] = JSON.parse(process.argv[1]); await runCheck(command, at, new AbortController().signal);`;
    const service = spawn(node, ['--input-type=module', '-e', code, JSON.stringify([at, stubborn(word, false)])], { stdio: 'ignore' });
    cleanup(t, () => { service.kill('SIGKILL'); });
    await eventually('it runs', 10_000, () => atWork(word).filter((pid) => pid !== service.pid).length >= 2);
    const helper = execFileSync('ps', ['-ax', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n').filter((line) => line.includes('watchdog.ts') && line.trim().split(/\s+/)[1] === `${service.pid}`).map((line) => Number(line.trim().split(/\s+/)[0]));
    assert.equal(helper.length, 1);
    process.kill(helper[0]!, 'SIGKILL');
    service.kill('SIGKILL');
    await eventually('the check is dead', 4000, () => atWork(word).length === 0);
  });

  test('keeping things: nothing of check 1 reaches check 2', { skip: !python && 'no python3' }, async (t) => {
    const leave = py(`
def put(path):
    def go(): open(path, 'w').write('x')
    return go
act('file', put('kept')); act('temp', put(os.environ['TMPDIR'] + '/kept')); act('shm', put('/dev/shm/factory-kept'))
rt = ctypes.CDLL('librt.so.1', use_errno=True)
act('sysv memory', lambda: libc.shmget(0x7ac70, 4096, 0o1600) >= 0)
act('sysv queue', lambda: libc.msgget(0x7ac70, 0o1600) >= 0)
act('posix queue', lambda: rt.mq_open(b'/factory-kept', 0o102, 0o600, None) >= 0)
os.system('echo kept-object | git hash-object -w --stdin; git config factory.kept x; git tag kept; git stash -u')`);
    const look = py(`
rt = ctypes.CDLL('librt.so.1', use_errno=True)
act('file', lambda: os.path.exists('kept')); act('temp', lambda: os.path.exists(os.environ['TMPDIR'] + '/kept')); act('shm', lambda: os.path.exists('/dev/shm/factory-kept'))
act('sysv memory', lambda: libc.shmget(0x7ac70, 0, 0) >= 0)
act('sysv queue', lambda: libc.msgget(0x7ac70, 0) >= 0)
act('posix queue', lambda: rt.mq_open(b'/factory-kept', 0) >= 0)
act('git object', lambda: os.system('git cat-file -e $(echo kept-object | git hash-object --stdin) 2>/dev/null') == 0)
act('git config', lambda: os.system('git config factory.kept >/dev/null') == 0)
act('git tag', lambda: os.system('git rev-parse -q --verify kept >/dev/null') == 0)
act('git stash', lambda: os.system('git rev-parse -q --verify refs/stash >/dev/null') == 0)`);
    const f = makeFactory(t, { config: { checks: [{ name: 'leave', command: leave }, { name: 'look', command: look }] } });
    const before = userState(f.repo);
    const run1 = await f.go();
    // The control: with the same copy and no sandbox, all is still there. "git stash -u" takes the file along.
    const at = await box(t);
    cleanup(t, () => { spawnSync('ipcrm', ['-M', '0x7ac70']); spawnSync('ipcrm', ['-Q', '0x7ac70']); rmSync('/dev/shm/factory-kept', { force: true }); execFileSync(PYTHON, ['-c', "import ctypes; ctypes.CDLL('librt.so.1').mq_unlink(b'/factory-kept')"]); });
    await outside(at, leave);
    await outside(at, ['git', 'stash', 'apply']);
    const control = await outside(at, look);
    assert.deepEqual(names(control.log, 'NOT'), [], control.log);
    const log = f.log(run1.id, 'look');
    assert.deepEqual(names(log, 'GOT'), [], log);
    assert.equal(names(log, 'NOT').length, 10, log);
    assert.ok(names(f.log(run1.id, 'leave'), 'GOT').includes('sysv memory'), 'check 1 did make them, for itself');
    assert.deepEqual(userState(f.repo), before);
  });

  const gone = async (t: TestContext, f: ReturnType<typeof makeFactory>, run: Run) => {
    assert.equal(run.state, 'AWAITING_APPROVAL', run.reason ?? run.feedback ?? '');
    await f.engine.act(run.id, { type: 'approve', sha: run.headSha! }, human);
    await f.engine.idle();
    assert.equal(f.get(run.id).state, 'DONE');
    for (const place of ['worktrees', 'tmp']) assert.equal(existsSync(join(f.dataDir, place, run.id)), false, `${place} is still there`);
    assert.equal(git(f.repo, 'worktree', 'list').split('\n').length, 1, 'git still lists a copy');
  };
  const BAD_NAME = `const fs = require('node:fs'); const at = (d) => Buffer.concat([Buffer.from(d + '/caf'), Buffer.from([0xe9])]);`;
  test('clean-up: a file whose name is not UTF-8', async (t) => {
    const f = makeFactory(t, { config: { checks: [js('name', `${BAD_NAME} fs.writeFileSync(at('.'), 'x'); fs.mkdirSync(at(process.env.TMPDIR)); console.log('MADE')`)] } });
    const run = await f.go();
    assert.match(f.log(run.id), /MADE/);
    await gone(t, f, run);
  });

  test('clean-up: folders deeper than the longest path', async (t) => {
    const f = makeFactory(t, { config: { checks: [js('deep', `const n = 'd'.repeat(200); for (let i = 0; i < 25; i++) { require('node:fs').mkdirSync(n); process.chdir(n) } console.log('MADE')`)] } });
    cleanup(t, () => { spawnSync('rm', ['-rf', f.dataDir]); });
    const run = await f.go();
    assert.match(f.log(run.id), /MADE/);
    await gone(t, f, run);
  });

  const FILES = {
    'package.json': '{"name":"x","version":"1.0.0","scripts":{"test":"node --test"}}',
    'x.test.js': `require('node:test').test('x', () => {});\n`,
    'größe/日本 語.txt': 'ünïcode\n',
  };
  const WORK = [
    { name: 'npm', command: ['npm', 'test'] },
    sh('git', 'set -e; test -z "$(git status --porcelain)"; git log --oneline; echo more >> README.md; git diff --stat; git status --short | grep README; git show HEAD:README.md'),
    sh('unicode', 'set -e; cat "größe/日本 語.txt"; echo x > "neu ß.txt"; mv "neu ß.txt" "$TMPDIR/ü ö"; cat "$TMPDIR/ü ö"; git ls-files | grep -c txt'),
    js('children', `const { spawn, execFileSync, fork } = require('node:child_process'); const c = spawn('cat'); let s = ''; c.stdout.on('data', (d) => s += d).on('end', () => { if (s !== 'through') process.exit(2); console.log(execFileSync('sh', ['-c', 'echo a | tr a b']).toString()); }); c.stdin.end('through');
      require('node:fs').writeFileSync('f.js', 'process.on("message", (m) => { process.send(m + 1); process.disconnect() })'); fork('./f.js').on('message', (m) => m === 2 || process.exit(3)).send(1);`),
    js('server', `const http = require('node:http'); const go = async (host, url) => { const s = http.createServer((q, r) => r.end('own')); await new Promise((ok, no) => s.on('error', no).listen(0, host, ok)); if (await (await fetch('http://' + url + ':' + s.address().port)).text() !== 'own') process.exit(2); s.close(); s.closeAllConnections() };
      (async () => { await go('127.0.0.1', '127.0.0.1'); await go('127.0.0.1', 'localhost'); await go('::1', '[::1]'); await go(undefined, 'localhost') })();`),
    ...(python ? [{ name: 'python', command: [PYTHON, '-c', 'import subprocess, tempfile, multiprocessing as m; f = tempfile.NamedTemporaryFile(); print(subprocess.check_output(["git", "rev-parse", "HEAD"])); q = m.Lock(); print("ok")'] }] : []),
  ];
  async function works(t: TestContext, root: string, repo: string): Promise<void> {
    const f = makeFactory(t, { root, repo, config: { checks: WORK } });
    const run = await f.go();
    assert.equal(f.log(run.id) && f.results(run.id).filter((r) => r.exitCode !== 0).map((r) => `${r.name}: ${r.exitCode}\n${r.log}`).join('\n'), '');
    assert.equal(run.state, 'AWAITING_APPROVAL', run.reason ?? run.feedback ?? '');
  }
  const PLACES: Record<string, (t: TestContext) => [root: string, repo: string]> = {
    'in the home folder, behind a link': (t) => { const home = join(tempDir(t), 'home'); useHome(t, home); initRepo(join(home, 'real/project'), FILES); symlinkSync(join(home, 'real'), join(home, 'code')); return [home, join(home, 'code/project')]; },
    'in /tmp': (t) => { const root = mkdtempSync('/tmp/factory-attack-'); cleanup(t, () => rmSync(root, { recursive: true, force: true })); return [root, initRepo(join(root, 'project'), FILES)]; },
    'in the home folder, sharing the objects of another': (t) => { const home = join(tempDir(t), 'home'); useHome(t, home); initRepo(join(home, 'first'), FILES); git(home, 'clone', '-q', '--shared', 'first', 'second'); return [home, join(home, 'second')]; },
  };
  for (const [name, make] of Object.entries(PLACES)) test(`normal work: a repository ${name}`, async (t) => works(t, ...make(t)));

  test('normal work: a repository with a file name that is not UTF-8', async (t) => {
    const root = tempDir(t);
    const repo = initRepo(join(root, 'repo'));
    execFileSync(node, ['-e', `${BAD_NAME} fs.writeFileSync(at('.'), 'x')`], { cwd: repo });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'old name');
    const f = makeFactory(t, { root, repo });
    await gone(t, f, await f.go());
  });

  test('normal work: 50 MB of output', async (t) => {
    const f = makeFactory(t, { config: { checks: [sh('much', 'head -c 50000000 /dev/zero | tr "\\0" x; echo END')] } });
    const [much] = f.results((await f.go()).id);
    assert.equal(much!.exitCode, 0);
    assert.match(much!.log, /xEND\n$/);
  });

  test('the whole service over HTTP, killed in the middle of a check and started again', async (t) => {
    const home = join(tempDir(t), 'home');
    const word = marker(t);
    const repo = initRepo(join(home, 'project'), FILES);
    const before = userState(repo);
    const file = join(home, 'config.json');
    // Waits the first time only: it cannot remember, so the test changes the file it looks at.
    writeFileSync(file, JSON.stringify(makeConfig(repo, { checks: [{ name: 'npm', command: ['npm', 'test'] }, sh('wait', 'test "$(git log -1 --format=%B "$1" | head -1)" = go || sleep 60', 'refs/heads/signal', word)] })));
    git(repo, 'branch', 'signal');
    put(home, { 'data/connections.json': '{"tool":"demo","auth":"none","provider":null,"model":null}' });
    const start = async () => {
      const child = spawn(node, [join(import.meta.dirname, '../src/main.ts')], { cwd: home, env: { ...process.env, HOME: home, PORT: '0', FACTORY_CONFIG: file, FACTORY_DATA: join(home, 'data') }, stdio: ['ignore', 'pipe', 'inherit'] });
      cleanup(t, () => { child.kill('SIGKILL'); });
      const [line] = await once(child.stdout, 'data') as [Buffer];
      const { url, token } = JSON.parse(line.toString()) as { url: string; token: string };
      const call = async (path: string, body?: unknown) => (await fetch(url + path, { ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } })).json() as Promise<{ run: Run; events: StoredEvent[] }>;
      const until = (id: string, ...states: string[]) => eventually(states.join(), 60_000, async () => { const reply = await call(`/api/runs/${id}`); return states.includes(reply.run.state) ? reply : null; });
      return { child, call, until };
    };
    const first = await start();
    const { run: { id } } = await first.call('/api/runs', { title: 'Do it', description: 'Please' });
    await eventually('the second check waits', 60_000, () => atWork(word).length > 0);
    first.child.kill('SIGKILL');
    await eventually('nothing lives on', 4000, () => withMarker(word).length === 0);

    git(repo, 'update-ref', 'refs/heads/signal', git(repo, 'commit-tree', '-m', 'go', 'HEAD^{tree}'));
    const second = await start();
    const cut = await second.until(id, 'NEEDS_ATTENTION');
    assert.match(cut.run.reason ?? '', /restart/);
    await second.call(`/api/runs/${id}/actions`, { type: 'retry' });
    const { run: judged } = await second.until(id, 'AWAITING_APPROVAL', 'NEEDS_ATTENTION');
    assert.equal(judged.state, 'AWAITING_APPROVAL', judged.reason ?? judged.feedback ?? '');
    second.child.kill('SIGTERM');
    await once(second.child, 'exit');

    const third = await start();
    assert.equal((await third.until(id, 'AWAITING_APPROVAL')).run.headSha, judged.headSha);
    await third.call(`/api/runs/${id}/actions`, { type: 'approve', sha: judged.headSha });
    const { run: done } = await third.until(id, 'DONE', 'NEEDS_ATTENTION');
    assert.equal(done.state, 'DONE', done.reason ?? '');
    assert.equal(git(repo, 'rev-parse', `factory/${id}`), judged.headSha);
    assert.deepEqual({ ...userState(repo), refs: [] }, { ...before, refs: [] });
    await eventually('no copy is left, nor that of the killed check', 5000, () => !existsSync(join(home, 'data/worktrees', id)) && !existsSync(join(home, 'data/tmp', id)) && git(repo, 'worktree', 'list').split('\n').length === 1);
    assert.deepEqual(readdirSync(home).sort(), ['config.json', 'data', 'project']);
  });
});
