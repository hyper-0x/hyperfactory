// The service refuses to start where checks cannot be kept in. This changes the computer it runs on (it removes and
// replaces bubblewrap and system settings), so it runs only on a throwaway one: ci.yml says so with FACTORY_TEST_THROWAWAY.
// It must begin without bubblewrap and without Ubuntu's profile for it.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { connect, createServer, type AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ownAddresses, refusal } from '../src/engine/internet.ts';
import { makeFactory } from './factory.ts';
import { cleanup, initRepo, linux, makeConfig, node, put, script, tempDir } from './helpers.ts';
import { ready } from './tools.ts';

const BWRAP = '/usr/bin/bwrap';
const root = (command: string, ...args: string[]) => execFileSync('sudo', ['/bin/sh', '-c', command, 'sh', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** Starts the service; its refusal, or null when it started. */
async function start(t: TestContext, data?: string, before: string[] = []): Promise<string | null> {
  const dir = tempDir(t);
  put(dir, { 'config.json': JSON.stringify(makeConfig(initRepo(join(dir, 'repo')))) });
  const child = spawn('/usr/bin/env', [...before, node, join(import.meta.dirname, '../src/main.ts')], { env: { ...process.env, PORT: '0', FACTORY_CONFIG: join(dir, 'config.json'), FACTORY_DATA: data ?? join(dir, 'data') }, stdio: ['ignore', 'pipe', 'pipe'] });
  let [out, err] = ['', ''];
  child.stdout.on('data', (d) => { out += d; child.kill('SIGTERM'); });
  child.stderr.on('data', (d) => { err += d; });
  const [code] = await once(child, 'close');
  if (out) { assert.match(out, /"factory":1/); return null; }
  t.diagnostic(err.trim());
  assert.equal(code, 1);
  assert.match(err, /^factory: [^\n]{20,900}\n$/, 'one line');
  assert.deepEqual(readdirSync(homedir()).filter((name) => name.startsWith('.factory-self-test')), []);
  return err;
}

/** A run with an agent whose sandbox does not start: the run says why, and the tool was not run. */
async function agentIsNotRun(t: TestContext, says: RegExp): Promise<void> {
  const w = await ready(t, 'pi', 'key');
  const ran = join(w.home, '..', 'ran');
  script(join(w.bin, 'pi'), `#!/bin/sh\n[ "$1" = --version ] && { echo 1.0; exit 0; }\necho ran > '${ran}'\n`);
  const f = makeFactory(t, { root: w.home, dataDir: w.dataDir, worker: w.connections.worker(), config: { maxAttempts: 3 } });
  const run = await f.go();
  assert.deepEqual([run.state, run.triesUsed], ['NEEDS_ATTENTION', 1]);
  assert.match(run.reason ?? '', says);
  assert.equal(existsSync(ran), false, 'the tool was not run');
}

// A real name server that reads nothing, so the system's own lookup hangs in Node's threads as it would in the service.
// In a process of its own, which is killed: it could not end while those lookups hang. The name server is changed for
// that process only, in a mount namespace of its own: the computer, and what reports this test, keep theirs.
async function hungLookups(t: TestContext): Promise<void> {
  const dir = tempDir(t);
  const source = (name: string) => JSON.stringify(join(import.meta.dirname, '../src', name));
  put(dir, {
    'resolv.conf': 'nameserver 127.0.0.2\noptions timeout:30 attempts:5\n',
    'nsswitch.conf': 'hosts: files dns\n',
    'repo/node_modules/pack/file': 'packed',
    'copy/x': '',
    'service.ts': `
      import { lookup } from 'node:dns/promises';
      import { readFileSync } from 'node:fs';
      import { stat } from 'node:fs/promises';
      import http2 from 'node:http2';
      import { duplexPair } from 'node:stream';
      import { MAX_CONNECTIONS, serveInternet } from ${source('engine/internet.ts')};
      import { copyCheckFolders } from ${source('engine/prepare.ts')};
      const [near, far] = duplexPair();
      serveInternet(near);
      const client = http2.connect('http://sandbox', { createConnection: () => far });
      let answered = 0;
      for (let i = 0; i < MAX_CONNECTIONS; i++) client.request({ ':method': 'CONNECT', ':authority': 'n' + i + '.example.com:443' }, { endStream: false }).on('response', () => answered++).on('error', () => {});
      const soon = (work) => Promise.race([work.then(() => true), new Promise((done) => setTimeout(done, 3000, false))]);
      await soon(new Promise(() => {}));
      const began = Date.now();
      await copyCheckFolders(${JSON.stringify(join(dir, 'repo'))}, ['node_modules'], ${JSON.stringify(join(dir, 'copy'))}, AbortSignal.timeout(60000), [${JSON.stringify(join(dir, 'repo'))}]);
      const said = { copied: readFileSync(${JSON.stringify(join(dir, 'copy/node_modules/pack/file'))}, 'utf8'), took: Date.now() - began, files: await soon(stat('/')), names: await soon(lookup('localhost')), answered };
      console.log(JSON.stringify(said));
      process.kill(process.pid, 'SIGKILL');
    `,
  });
  const server = spawn('sudo', ['/usr/bin/python3', '-c', "import socket,sys; s=socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.bind(('127.0.0.2', 53)); print('up', flush=True); sys.stdin.read()"], { stdio: ['pipe', 'pipe', 'inherit'] });
  cleanup(t, async () => { server.stdin.end(); await once(server, 'close'); });
  await once(server.stdout, 'data');
  const own = 'mount --bind "$1/resolv.conf" /etc/resolv.conf && mount --bind "$1/nsswitch.conf" /etc/nsswitch.conf && shift && exec "$@"';
  const me = ['/usr/bin/setpriv', `--reuid=${process.getuid!()}`, `--regid=${process.getgid!()}`, '--init-groups', '/usr/bin/env', `HOME=${homedir()}`, `PATH=${process.env['PATH']}`, `TMPDIR=${tmpdir()}`];
  const service = spawn('sudo', ['/usr/bin/unshare', '--mount', '/bin/sh', '-c', own, 'sh', dir, ...me, node, join(dir, 'service.ts')], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  service.stdout.on('data', (d) => { out += d; });
  await once(service, 'close');
  const said = JSON.parse(out) as { copied: string; took: number; files: boolean; names: boolean; answered: number };
  t.diagnostic(out.trim());
  assert.deepEqual([said.copied, said.files, said.answered], ['packed', true, 0]);
  assert.ok(said.took < 20_000, `${said.took} ms`);
  // The control: the lookups do hang, and hold what Node gives to lookups: another one has to wait.
  assert.equal(said.names, false);
}

test('every reason not to start, and the way out of each', { skip: (!linux || !process.env['FACTORY_TEST_THROWAWAY']) && 'only on a throwaway computer' }, async (t) => {
  const commands = (text: string) => [...text.matchAll(/"(sudo [^"]+)"/g)].map((m) => m[1]!);
  const follow = (text: string) => { for (const command of commands(text)) execFileSync('/bin/sh', ['-c', command.replace('apt install', 'apt-get install -y')], { stdio: ['ignore', 'ignore', 'inherit'] }); };

  await t.test('bubblewrap is not installed', async (t) => {
    assert.equal(existsSync(BWRAP), false);
    const refusal = await start(t);
    assert.match(refusal ?? '', /not installed/);
    await agentIsNotRun(t, /^The sandbox for Pi cannot work here, so Pi was not run: bubblewrap .* is not installed/);
    follow(refusal!);
    assert.ok(existsSync(BWRAP));
  });
  await t.test('it is setuid', async (t) => {
    root(`chmod u+s ${BWRAP}`);
    const refusal = await start(t);
    assert.match(refusal ?? '', /setuid/);
    follow(refusal!);
  });
  await t.test('Ubuntu blocks it, until its own profile is there', async (t) => {
    const refusal = await start(t);
    assert.match(refusal ?? '', /Ubuntu/);
    assert.equal(commands(refusal!).length, 3);
    await agentIsNotRun(t, /^The sandbox for Pi did not start, so Pi was not run\. Ubuntu does not let bubblewrap/);
    follow(refusal!);
    assert.equal(await start(t), null, 'the commands it gives are enough');
  });
  await t.test('an address of ours that no interface list shows is refused, whatever ip_nonlocal_bind says', async (t) => {
    const why = async (address: string) => refusal([address], await ownAddresses([address]));
    const listens = (on: string) => ['4', '6'].forEach((v) => root(`sysctl -q -w net.ipv${v}.ip_nonlocal_bind=${on}`));
    for (const v of ['4', '6']) {
      const before = root(`cat /proc/sys/net/ipv${v}/ip_nonlocal_bind`).trim();
      cleanup(t, () => { root(`sysctl -q -w net.ipv${v}.ip_nonlocal_bind=${before}`); });
    }
    const routed = ['10.9.9.9', 'fd00:9::9'], bridged = '10.9.8.7', otherSource = '10.9.9.10';
    for (const address of [...routed, bridged, otherSource]) assert.equal(await why(address), null, `${address} is an address like any other`);
    for (const address of routed) {
      root(`ip route add local ${address} dev lo`);
      cleanup(t, () => { root(`ip route del local ${address} dev lo`); });
    }
    // A bridge with nothing on it: it has no link.
    root(`ip link add fkbr0 type bridge; ip addr add ${bridged}/24 dev fkbr0; ip link set fkbr0 up`);
    cleanup(t, () => { root('ip link del fkbr0'); });
    root(`ip route add local ${otherSource} dev lo src 127.0.0.1`);
    cleanup(t, () => { root(`ip route del local ${otherSource} dev lo`); });
    for (const address of [...routed, bridged, otherSource]) {
      // It is this computer: a server here answers there. Both ends are dropped before anything is taken away.
      const server = createServer((socket) => socket.destroy()).listen(0, address.includes(':') ? '::' : '0.0.0.0');
      await once(server, 'listening');
      const client = connect((server.address() as AddressInfo).port, address);
      await once(client, 'connect');
      client.destroy();
      server.close();
    }
    for (const setting of ['0', '1']) {
      listens(setting);
      for (const address of [...routed, bridged]) assert.equal(await why(address), 'an address of this computer', `${address}, ip_nonlocal_bind=${setting}`);
    }
    // Where the route names another source, only listening tells; it tells nothing while anything may be listened on.
    listens('0');
    assert.equal(await why(otherSource), 'an address of this computer');
  });
  await t.test('lookups that never answer do not stop a check folder from being prepared', hungLookups);
  await t.test('the Windows Subsystem for Linux', async (t) => {
    const file = '/proc/sys/kernel/osrelease';
    const fake = join(tempDir(t), 'osrelease');
    put(join(fake, '..'), { osrelease: '6.6.87.2-microsoft-standard-WSL2\n' });
    root(`mount --bind "$1" ${file}`, fake);
    cleanup(t, () => { root(`umount ${file}`); });
    assert.match(await start(t) ?? '', /Windows Subsystem/);
  });
  await t.test('no namespaces at all', async (t) => {
    const before = root('cat /proc/sys/user/max_user_namespaces').trim();
    root('echo 0 > /proc/sys/user/max_user_namespaces');
    cleanup(t, () => { root(`echo ${before} > /proc/sys/user/max_user_namespaces`); });
    assert.match(await start(t) ?? '', /does not start on this system/);
  });

  for (const [program, name] of [['setpriv', 'util-linux'], ['prlimit', 'util-linux'], ['nice', 'coreutils']] as const) await t.test(`${program} is missing`, async (t) => {
    root(`mv /usr/bin/${program} /usr/bin/${program}.away`);
    cleanup(t, () => { root(`mv /usr/bin/${program}.away /usr/bin/${program}`); });
    assert.match(await start(t) ?? '', new RegExp(`/usr/bin/${program} is missing.*"${name}"`));
  });
  await t.test('crash files: a limit of 0, and a server that takes them', async (t) => {
    const file = '/proc/sys/kernel/core_pattern';
    const before = root(`cat ${file}`).trim();
    cleanup(t, () => { root(`printf %s "$1" > ${file}`, before); });
    const set = (pattern: string) => root(`printf %s "$1" > ${file}`, pattern);
    const with0 = async (pattern: string) => { set(pattern); return await start(t, undefined, ['prlimit', '--core=0:0']); };
    assert.match(await with0('|/usr/share/apport/apport -p%p') ?? '', /crash files .*LimitCORE=1/);
    assert.match(await with0('|/usr/lib/systemd/systemd-coredump %P %u %g %s %t %c %h') ?? '', /LimitCORE=1/, 'it notes the command line');
    assert.equal(await with0('core'), null);
    // A server is asked at every limit. Older kernels do not take such a pattern, or take it as a file name.
    set('@/run/crashes.socket');
    if (root(`cat ${file}`).startsWith('@')) assert.match(await start(t) ?? '', /begins with "@"/);
    else t.diagnostic('this kernel does not take "@" in core_pattern');
  });
  await t.test('a data folder where no socket can be made', async (t) => {
    const dir = tempDir(t);
    root('command -v mkfs.vfat > /dev/null || apt-get install -y -q dosfstools; truncate -s 40M "$1/disk"; mkfs.vfat "$1/disk"; mkdir "$1/data"; mount -o "loop,uid=$2" "$1/disk" "$1/data"', dir, String(process.getuid!()));
    cleanup(t, () => { root('umount "$1/data"; rm -f "$1/disk"', dir); });
    const refusal = await start(t, join(dir, 'data'));
    assert.match(refusal ?? '', /data folder .* cannot hold sockets/);
    assert.doesNotMatch(refusal!, /namespaces/);
  });

  // From here a bubblewrap that leaves something out. The setting and the profile, which goes by the name of the program,
  // are off so that the real one works under another name.
  root(`apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict; echo 0 > /proc/sys/kernel/apparmor_restrict_unprivileged_userns; mv ${BWRAP} ${BWRAP}.real`);
  const broken: Record<string, [change: string, says: RegExp]> = {
    'no filter': [`drop = {'--seccomp': 1}`, /socket file/],
    'the network of the computer': [`swap = lambda a: ['--unshare-user', '--unshare-pid', '--unshare-ipc'] if a == ['--unshare-all'] else a`, /127\.0\.0\.1/],
    'a home folder that is there': [`swap = lambda a: ['--ro-bind', home, home] if a == ['--tmpfs', home] else [] if a == ['--remount-ro', home] else a`, /read a file in the home folder/],
    'a home folder that can be written': [`swap = lambda a: ['--bind', home, home] if a == ['--tmpfs', home] else [] if a == ['--remount-ro', home] else a`, /write in the home folder/],
    'a system that can be written': [`swap = lambda a: ['--bind', '/', '/'] if a == ['--ro-bind', '/', '/'] else a`, /write in the data folder/],
    'a git folder that can be written': [`swap = lambda a: a + ['--bind', a[1][:-3] + 'git', a[1][:-3] + 'git'] if a[0] == '--bind' and a[1].endswith('/self-test/tmp') else a`, /git folder/],
    'a project that is there': [`swap = lambda a: ['--ro-bind', a[1], a[1]] if a[0] == '--tmpfs' and a[1].endswith('/self-test/repo') else [] if a[0] == '--remount-ro' and a[1].endswith('/self-test/repo') else a`, /read a file in the project's folder/],
    'a copy that can be moved': [`swap = lambda a: ['--bind', a[1].rsplit('/', 1)[0], a[1].rsplit('/', 1)[0]] if a[0] == '--bind' and '/copies/' in a[1] else a`, /move its own folder/],
    'processes that stay': [`drop = {'--as-pid-1': 0, '--die-with-parent': 0}; swap = lambda a: ['--unshare-user', '--unshare-net', '--unshare-ipc'] if a == ['--unshare-all'] else a`, /leave a process behind/],
    'no sandbox at all': [`real = None`, /does not protect/],
  };
  cleanup(t, () => { root(`mv ${BWRAP}.real ${BWRAP}`); });
  await t.test('control: the same stand-in that leaves nothing out', async (t) => {
    standIn('');
    assert.equal(await start(t), null);
  });
  for (const [name, [change, says]] of Object.entries(broken)) await t.test(`a sandbox with ${name}`, async (t) => {
    standIn(change);
    assert.match(await start(t) ?? 'it started', says);
  });

  function standIn(change: string) {
    root(`printf '%s' "$1" > ${BWRAP}; chmod 755 ${BWRAP}`, `#!/usr/bin/python3
import os, sys
real, drop, swap, home = '${BWRAP}.real', {}, (lambda a: a), os.path.expanduser('~')
${change}
args = sys.argv[1:]
if args == ['--version']: os.execv('${BWRAP}.real', ['bwrap', '--version'])
at = args.index('--')
if real is None: os.execvp(args[at + 1], args[at + 1:])
size = {'--ro-bind': 2, '--bind': 2, '--dev': 1, '--proc': 1, '--tmpfs': 1, '--remount-ro': 1, '--cap-drop': 1, '--seccomp': 1}
out, i = [], 0
while i < at:
    one = args[i:i + 1 + size.get(args[i], 0)]
    i += len(one)
    if one[0] not in drop: out += swap(one)
os.set_inheritable(3, True)
os.execv(real, ['bwrap'] + out + args[at:])
`);
  }
});
