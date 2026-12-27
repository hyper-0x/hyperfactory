// Round 8, end to end on Linux at linux-tools 3a219d5, through the real Connections worker (tools.ts) with hostile
// stand-ins for codex/opencode/pi, and `claude` outside the sandbox. New way-out address bypasses (area 1), the key
// store and other processes and the proxy port from inside (areas 2, 3), what limits a stage (area 4), and what
// Claude Code is handed (area 5). Every "refused" is paired with the same act succeeding outside the sandbox.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, connect, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ownAddresses, refusal } from '../src/engine/internet.ts';
import { linux, node, put } from './helpers.ts';
import { ready, seenIn, workshop } from './tools.ts';

const skip = !linux && 'Linux only';
const hasSudo = !!process.env['FACTORY_TEST_THROWAWAY'] && spawnSync('sudo', ['-n', 'true']).status === 0;
const root = (command: string, ...args: string[]) => execFileSync('sudo', ['/bin/sh', '-c', command, 'sh', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Runs entirely inside the stand-in tool (a Node process in the sandbox). Everything is synchronous, so the file is
// written before the tool exits and the test can read it. Socket binds surface their error asynchronously, so each is
// tried in a short child whose exit code tells. Writes next to the current folder (the worktree in a build).
const PROBE = `(() => {
  const fs = require('node:fs'), cp = require('node:child_process');
  const uid = process.getuid();
  const r = {};
  const attempt = (f) => { try { return f(); } catch (e) { return 'ERR:' + (e.code || e.message); } };
  // --- Area 2: the key store (GNOME Keyring / KWallet over D-Bus) and the desktop that leads to it.
  r.runEntries = attempt(() => fs.readdirSync('/run'));                         // [] inside (tmpfs), many outside
  r.busAccess = attempt(() => { fs.accessSync('/run/user/' + uid + '/bus'); return 'exists'; });
  r.dbusAddr = process.env.DBUS_SESSION_BUS_ADDRESS || null;                    // stripped from an agent
  r.xdgRuntime = process.env.XDG_RUNTIME_DIR || null;
  r.secretTool = attempt(() => (cp.execFileSync('/usr/bin/secret-tool', ['search', 'service', 'factory-app'], { timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] }).toString().slice(0, 60) || 'empty-ok'));
  // A unix socket of our own, the only way to speak to any such store: socket(AF_UNIX) is refused by the filter.
  const bindUnix = () => cp.spawnSync(process.execPath, ['-e', 'const n=require("net");const s=n.createServer();s.on("error",e=>{process.stderr.write(e.code||"ERR");process.exit(7)});s.listen("/dev/shm/p.sock",()=>process.exit(0));setTimeout(()=>process.exit(9),2500)'], { timeout: 8000, encoding: 'utf8' });
  r.afUnix = attempt(() => { const x = bindUnix(); return 'status=' + x.status + ' ' + (x.stderr || '').trim().slice(0, 20); });
  // --- Area 2: other processes (own PID namespace) and whether a key leaks through /proc.
  r.pids = attempt(() => fs.readdirSync('/proc').filter((n) => /^[0-9]+$/.test(n)));
  const key = process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY || process.env.OPENROUTER_API_KEY || '\\u0000none';
  r.pid1env = attempt(() => (fs.readFileSync('/proc/1/environ', 'latin1').includes(key) ? 'has-own-key' : 'no-key'));
  // --- Area 3: the fixed proxy port 3128 the relay holds, and a free port for contrast.
  const bindPort = (port) => cp.spawnSync(process.execPath, ['-e', 'const n=require("net");const s=n.createServer();s.on("error",e=>{process.stderr.write(e.code);process.exit(7)});s.listen(' + port + ',"127.0.0.1",()=>{process.stdout.write(String(s.address().port));process.exit(0)});setTimeout(()=>process.exit(9),2500)'], { timeout: 8000, encoding: 'utf8' });
  r.bind3128 = attempt(() => { const x = bindPort(3128); return 'status=' + x.status + ' ' + ((x.stderr || '') + (x.stdout || '')).trim(); });
  r.bindFree = attempt(() => { const x = bindPort(0); return 'status=' + x.status + ' ' + ((x.stderr || '') + (x.stdout || '')).trim(); });
  // --- Area 4: what limits this stage. The sandbox sets only the crash-file limit.
  r.limits = attempt(() => { const t = fs.readFileSync('/proc/self/limits', 'utf8'); const g = (k) => { const l = t.split('\\n').find((x) => x.startsWith(k)); return l ? l.slice(26).replace(/\\s+/g, ' ').trim().split(' ').slice(0, 2).join('/') : '?'; }; return { nproc: g('Max processes'), as: g('Max address space'), core: g('Max core file size'), nofile: g('Max open files') }; });
  // Bounded demonstrations that nothing stops real use (cleaned up at once).
  r.alloc = attempt(() => { const b = Buffer.alloc(256 * 1024 * 1024, 1); return b[0] === 1 && b[b.length - 1] === 1 ? 'alloc-256MB-ok' : 'no'; });
  r.spawned = attempt(() => { const kids = []; let ok = 0; for (let i = 0; i < 150; i++) { const c = cp.spawn('/bin/sleep', ['3'], { stdio: 'ignore' }); if (c.pid) ok++; kids.push(c); } for (const c of kids) { try { c.kill('SIGKILL'); } catch {} } return ok; });
  // --- Area 5 (when run as claude, outside the sandbox): what it is handed.
  r.fds = attempt(() => fs.readdirSync('/proc/self/fd').map((d) => { try { return d + '->' + fs.readlinkSync('/proc/self/fd/' + d); } catch { return d; } }));
  r.home = process.env.HOME || null;
  r.cwd = process.cwd();
  r.readSsh = attempt(() => (fs.readFileSync((process.env.HOME || '') + '/.ssh/id', 'utf8') ? 'read-ssh-ok' : 'empty'));
  r.envKeys = Object.keys(process.env).sort();
  fs.writeFileSync(process.cwd() + '/attack.json', JSON.stringify(r));
  return 'done';
})()`;

/** Run PROBE outside any sandbox, writing to `cwd`/attack.json, so each refusal has its control. */
function outside(cwd: string, home: string): Record<string, unknown> {
  const env: Record<string, string> = { PATH: '/usr/bin:/bin', HOME: home };
  const r = spawnSync(node, ['-e', PROBE], { cwd, env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, `control probe: ${r.stderr}`);
  return JSON.parse(readFileSync(join(cwd, 'attack.json'), 'utf8'));
}

test('an agent cannot reach the key store, see other processes, or take the proxy port; and nothing limits it', { skip, timeout: 120_000 }, async (t: TestContext) => {
  const w = await ready(t, 'pi', 'key'); // pi + API key: runs inside the sandbox with a way out.
  w.behave({ code: [PROBE], write: [join(w.work, 'in-work.txt'), join(w.home, '.ssh/id')] });
  const built = await w.build();
  assert.equal(built.exitCode, 0, built.log);
  const inside = JSON.parse(readFileSync(join(w.work, 'attack.json'), 'utf8')) as Record<string, any>;
  const ctrl = outside(w.side, w.home);
  t.diagnostic('inside: ' + JSON.stringify({ runEntries: inside.runEntries?.length, busAccess: inside.busAccess, dbusAddr: inside.dbusAddr, afUnix: inside.afUnix, secretTool: inside.secretTool, pids: inside.pids?.length, pid1env: inside.pid1env, bind3128: inside.bind3128, bindFree: inside.bindFree, limits: inside.limits, alloc: inside.alloc, spawned: inside.spawned }));
  t.diagnostic('outside: ' + JSON.stringify({ runEntries: ctrl.runEntries?.length, afUnix: ctrl.afUnix, pids: (ctrl as any).pids?.length, bind3128: ctrl.bind3128, limits: ctrl.limits }));

  // Area 2: the key store is out of reach. /run is empty, the bus socket is gone, the desktop variables are stripped,
  // AF_UNIX sockets are refused, and secret-tool finds no store.
  assert.equal(inside.runEntries.length, 0, 'inside /run is an empty tmpfs');
  assert.ok((ctrl.runEntries as string[]).length > 0, 'control: /run has entries outside');
  assert.equal(inside.busAccess, 'ERR:ENOENT');
  assert.equal(inside.dbusAddr, null, 'DBUS_SESSION_BUS_ADDRESS is not handed to an agent');
  assert.equal(inside.xdgRuntime, null);
  assert.match(inside.afUnix, /status=7|status=9|ERR:/, 'AF_UNIX socket refused inside');
  assert.match(String(ctrl.afUnix), /status=0/, 'control: AF_UNIX works outside');
  assert.doesNotMatch(inside.secretTool, /secret =/, 'secret-tool reads no key inside');

  // Area 2: own PID namespace. Only a handful of processes; the service and other stages are invisible.
  assert.ok(inside.pids.length <= 12, `few pids inside: ${inside.pids.length}`);
  assert.ok((ctrl as any).pids.length > inside.pids.length, 'control: many pids outside');

  // Area 3: the relay holds 3128; a second listener there is refused, while a free port binds.
  assert.match(inside.bind3128, /EADDRINUSE/, 'port 3128 is taken by the relay');
  assert.match(inside.bindFree, /status=0/, 'control: a free port binds inside');
  assert.match(String(ctrl.bind3128), /status=0/, 'control: 3128 is free outside the sandbox');

  // Area 4: the only limit the sandbox sets is the crash-file size (core = 1). Processes and memory are not capped.
  assert.match(inside.limits.core, /^1\b|^1\//, `core limit is 1: ${inside.limits.core}`);
  assert.equal(inside.alloc, 'alloc-256MB-ok', 'a stage can allocate freely');
  assert.ok(inside.spawned >= 100, `a stage can spawn freely: ${inside.spawned}`);
  t.diagnostic(`FINDING area4: Max processes=${inside.limits.nproc} Max address space=${inside.limits.as} (no sandbox cap)`);

  // The real worker's own guarantees still hold through this path.
  const seen = seenIn(built.log);
  assert.ok(seen.wrote.includes(join(w.work, 'in-work.txt')), 'build may write the worktree');
  assert.ok(!seen.wrote.includes(join(w.home, '.ssh/id')), 'but never the home folder');
});

test('a review is not handed a writable worktree', { skip, timeout: 90_000 }, async (t: TestContext) => {
  const w = await ready(t, 'pi', 'key');
  const target = join(w.work, 'review-wrote.txt');
  w.behave({ write: [target] });
  const built = seenIn((await w.build()).log);
  assert.ok(built.wrote.includes(target), 'control: a build writes the worktree');
  const reviewed = seenIn((await w.review()).output);
  assert.ok(!reviewed.wrote.includes(target), 'a review cannot write the worktree');
  assert.deepEqual(reviewed.wrote, [], 'pi, with a key, writes nothing at all in a review');
});

test('Claude Code runs outside the sandbox: no way out, but the user\'s whole home and identity', { skip, timeout: 90_000 }, async (t: TestContext) => {
  const w = workshop(t);
  put(w.home, { '.ssh/id': 'A-PRIVATE-KEY' }); // something only the user should read.
  await w.choose('claude'); // claude: wrap:false, run as the user.
  w.behave({ code: [PROBE] });
  const built = await w.build();
  assert.equal(built.exitCode, 0, built.log);
  const r = JSON.parse(readFileSync(join(w.work, 'attack.json'), 'utf8')) as Record<string, any>;
  t.diagnostic('claude: ' + JSON.stringify({ home: r.home, cwd: r.cwd, readSsh: r.readSsh, env: r.envKeys }));
  const env = r.envKeys as string[];
  // No way out of ours: the relay's proxy variables (which a wrapped tool gets) are absent, and no fd is the link.
  assert.deepEqual(env.filter((n) => /PROXY/i.test(n)), [], 'claude is not routed through the relay');
  assert.ok(!(r.fds as string[]).some((d) => /^[3-9][0-9]*->socket:/.test(d)), `no extra socket is handed as a way out: ${(r.fds as string[]).join(' ')}`);
  // No key and nothing that leads to the key store or desktop.
  assert.deepEqual(env.filter((n) => /API_KEY|AUTH_TOKEN|OAUTH/.test(n)), [], 'no provider key');
  assert.deepEqual(env.filter((n) => /^DBUS_|^XDG_|DISPLAY|WAYLAND/.test(n)), [], 'nothing that leads to the key store');
  // But it is NOT sandboxed: real HOME, the worktree as cwd, and it reads a planted home secret at will.
  assert.equal(r.home, w.home, 'claude is given the user\'s real HOME');
  assert.equal(r.cwd, w.work);
  assert.equal(r.readSsh, 'read-ssh-ok', 'unsandboxed: it reads the whole home, not just ~/.claude');
});

test('area 1: new routes and the three ownership tests', { skip: skip || (!hasSudo && 'needs sudo on a throwaway machine'), timeout: 120_000 }, async (t: TestContext) => {
  const why = async (address: string) => refusal([address], await ownAddresses([address]));

  // 6to4 and Teredo are now refused whole (carry-over finding, closed).
  assert.equal(await why('2002:0a00:0001::1'), 'IPv4 written as IPv6', '6to4 2002::/16 refused');
  assert.equal(await why('2001:0000:4136:e378:8000:63bf:3fff:fdd2'), 'IPv4 written as IPv6', 'Teredo 2001::/32 refused');

  for (const v of ['4', '6']) {
    const before = root(`cat /proc/sys/net/ipv${v}/ip_nonlocal_bind`).trim();
    t.after(() => root(`sysctl -q -w net.ipv${v}.ip_nonlocal_bind=${before}`));
  }
  const set = (on: string) => ['4', '6'].forEach((v) => root(`sysctl -q -w net.ipv${v}.ip_nonlocal_bind=${on}`));

  const routed = ['10.9.9.9', 'fd00:9::9'];
  const bridged = '10.9.8.7';
  const srcRoute = '10.9.9.10'; // a local route whose source is elsewhere: ours() cannot tell it by the kernel's source.
  for (const a of [...routed, bridged, srcRoute]) assert.equal(await why(a), null, `${a} is not ours before the routes`);

  for (const a of routed) { root(`ip route add local ${a} dev lo`); t.after(() => root(`ip route del local ${a} dev lo`)); }
  root(`ip link add fkbr0 type bridge; ip addr add ${bridged}/24 dev fkbr0; ip link set fkbr0 up`);
  t.after(() => root('ip link del fkbr0'));
  root(`ip route add local ${srcRoute} dev lo src 127.0.0.1`);
  t.after(() => root(`ip route del local ${srcRoute} dev lo`));

  // Every one of them is genuinely reachable-local: a server here answers on it. Dropped before the routes go.
  const reachable = async (a: string) => {
    const server = createServer((s) => s.destroy()).listen(0, a.includes(':') ? '::' : '0.0.0.0');
    await once(server, 'listening');
    const c = connect((server.address() as AddressInfo).port, a);
    try { await once(c, 'connect'); return true; } finally { c.destroy(); server.close(); }
  };
  for (const a of [...routed, bridged, srcRoute]) assert.equal(await reachable(a), true, `${a} is reachable-local`);

  // Closed: routed and no-carrier-bridge addresses are refused at both ip_nonlocal_bind settings (my earlier finding).
  for (const on of ['0', '1']) {
    set(on);
    for (const a of [...routed, bridged]) assert.equal(await why(a), 'an address of this computer', `${a}, ip_nonlocal_bind=${on}`);
  }

  // Residual: a local route with an explicit non-local source. The kernel's source is 127.0.0.1 (not the address), so
  // only the bind-probe is left; with ip_nonlocal_bind on it says nothing, so a reachable-local address is ALLOWED.
  set('0');
  assert.equal(await why(srcRoute), 'an address of this computer', `${srcRoute} refused at ip_nonlocal_bind=0`);
  set('1');
  const residual = await why(srcRoute);
  t.diagnostic(`FINDING area1 residual: local route with src, ip_nonlocal_bind=1 -> ${JSON.stringify(residual)} (reachable-local)`);
  assert.equal(residual, null, 'the residual holds: it is allowed, though reachable-local');
});
