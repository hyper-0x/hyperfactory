// What only the Linux sandbox promises, or keeps in its own way. Every act is also done outside the sandbox, where it must work.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { sandboxed } from '../src/engine/sandbox.ts';
import { filter } from '../src/engine/sandbox-linux.ts';
import { selfTest } from '../src/engine/self-test.ts';
import { makeFactory } from './factory.ts';
import { atWork, cleanup, descendants, eventually, git, initRepo, js, linux, makeConfig, marker, node, put, script, sh, tempDir, withMarker } from './helpers.ts';

const only = { skip: !linux && 'Linux only' };
const EPERM = 1, ENOSYS = 38;

/** Sets variables for one test: the sandbox looks at the environment of the service. */
function setEnv(t: TestContext, values: Record<string, string>) {
  for (const [name, value] of Object.entries(values)) {
    const before = process.env[name];
    process.env[name] = value;
    cleanup(t, () => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
  }
}
function inside(work: string, command: string[], options: { gitFolder?: string; stdio?: (number | 'pipe')[] } = {}) {
  const [program, ...args] = sandboxed(command, { writable: [work], ...(options.gitFolder ? { gitFolder: options.gitFolder } : {}) });
  return spawnSync(program!, args, { cwd: work, encoding: 'utf8', timeout: 60_000, ...(options.stdio ? { stdio: options.stdio } : {}) });
}
const noSudo = !linux || (spawnSync('sudo', ['-n', 'true']).status !== 0 && 'needs sudo');
const folder = (path: string) => { mkdirSync(path, { recursive: true }); return path; };

describe('the filter', () => {
  test('there is one for x64 and one for arm64, and none for other processors', () => {
    for (const arch of ['x64', 'arm64']) assert.equal(filter(arch).length % 8, 0);
    assert.notDeepEqual(filter('x64'), filter('arm64'));
    for (const arch of ['ia32', 'riscv64']) assert.throws(() => filter(arch), /processor/);
  });

  test('sockets of every kind, io_uring, keyrings, namespaces, mounts, tracing and other call formats are refused', only, async (t) => {
    const dir = tempDir(t);
    const program = join(dir, 'syscalls');
    execFileSync('cc', ['-O1', '-o', program, join(import.meta.dirname, 'fixtures/syscalls.c')], { stdio: 'inherit' });
    const work = folder(join(dir, 'work'));
    // The sockets lie in the folder of the check, where nothing but the filter is in the way.
    const [stream, datagram, abstract] = [join(work, 's'), join(work, 'd'), `factorytest-${process.pid}`];
    const listeners = spawn('python3', ['-c', `
import socket, sys, time
a = socket.socket(socket.AF_UNIX); a.bind(sys.argv[1]); a.listen()
b = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM); b.bind(sys.argv[2])
c = socket.socket(socket.AF_UNIX); c.bind('\\0' + sys.argv[3]); c.listen()
print('up', flush=True); time.sleep(100)`, stream, datagram, abstract], { stdio: ['ignore', 'pipe', 'inherit'] });
    const ended = once(listeners, 'exit');
    cleanup(t, async () => { listeners.kill('SIGKILL'); await ended; });
    await once(listeners.stdout, 'data');

    const read = (text: string) => Object.fromEntries(text.trim().split('\n').slice(0, -1).map((line) => [line.split(' ')[0]!, Number(line.split(' ')[1])]));
    const outside = spawnSync(program, [stream, datagram, abstract], { encoding: 'utf8' });
    const within = inside(work, [program, stream, datagram, abstract]);
    assert.match(outside.stdout, /OVER/, outside.stderr);
    assert.match(within.stdout, /OVER/, within.stderr);
    const [free, kept] = [read(outside.stdout), read(within.stdout)];
    t.diagnostic(`outside: ${JSON.stringify(free)}`);
    for (const [name, errno] of Object.entries(kept)) {
      if (name.startsWith('may-')) assert.deepEqual([errno, free[name]], [0, 0], name);
      else {
        assert.equal(errno, name === 'clone3' ? ENOSYS : EPERM, name);
        assert.notEqual(free[name], errno, `${name}: outside the sandbox the kernel answers something else`);
      }
    }
    for (const name of ['stream-file', 'datagram-file', 'stream-abstract', 'pair-datagram', 'pair-seqpacket', 'io_uring', 'keyctl', 'add_key', 'unshare-user', 'unshare-net', 'clone-user', 'open_tree', 'ptrace']) assert.equal(free[name], 0, `${name} works outside`);
    assert.ok(Object.keys(kept).length >= (process.arch === 'x64' ? 26 : 23), JSON.stringify(kept));
  });
});

describe('the home folder', only, () => {
  test('a secret that its owner replaces again and again during the check never shows', async (t) => {
    const root = tempDir(t);
    const [home, work] = [folder(join(root, 'home')), folder(join(root, 'work'))];
    setEnv(t, { HOME: home });
    const secret = join(home, '.ssh/id');
    put(home, { '.ssh/id': 'FAKE' });
    const code = `const fs = require('node:fs'); const end = Date.now() + 1500; let seen = 0, tries = 0;
      while (Date.now() < end) { tries++; try { if (fs.readFileSync(process.argv[1], 'utf8').includes('FAKE')) seen++; } catch {} } console.log(JSON.stringify({ seen, tries }));`;
    const timer = setInterval(() => { put(home, { '.ssh/new': 'FAKE' }); renameSync(join(home, '.ssh/new'), secret); renameSync(join(home, '.ssh'), join(home, 'x')); renameSync(join(home, 'x'), join(home, '.ssh')); }, 5);
    cleanup(t, () => clearInterval(timer));
    const ask = async (command: string[]) => {
      const child = spawn(command[0]!, command.slice(1), { cwd: work, stdio: ['ignore', 'pipe', 'inherit'] });
      let text = '';
      child.stdout.on('data', (d) => { text += d; });
      await once(child, 'close');
      return JSON.parse(text) as { seen: number; tries: number };
    };
    const command = [node, '-e', code, secret];
    const kept = await ask(sandboxed(command, { writable: [work] }));
    assert.ok(kept.tries > 100);
    assert.equal(kept.seen, 0);
    assert.ok((await ask(command)).seen > 0);
  });

  test('sign-ins behind a link to a place outside the home folder are hidden there', (t) => {
    const root = tempDir(t);
    const [home, work] = [folder(join(root, 'home')), folder(join(root, 'work'))];
    put(root, { 'keys/id': 'FAKE\n', 'dotfiles/netrc': 'FAKE\n', 'plain/x': 'plain\n' });
    symlinkSync(join(root, 'keys'), join(home, '.ssh'));
    symlinkSync(join(root, 'dotfiles/netrc'), join(home, '.netrc'));
    setEnv(t, { HOME: home });
    const look = ['/bin/sh', '-c', 'cat "$1/keys/id" "$1/dotfiles/netrc" "$HOME/.ssh/id" "$HOME/.netrc"; cat "$1/plain/x"; echo OVER', 'sh', realpathSync(root)];
    assert.equal(inside(work, look).stdout, 'plain\nOVER\n');
    assert.equal(execFileSync(look[0]!, look.slice(1), { encoding: 'utf8' }), `${'FAKE\n'.repeat(4)}plain\nOVER\n`);
  });

  test('a repository that borrows objects works, but a borrowed folder never opens the home folder or a sign-in', async (t) => {
    const root = tempDir(t);
    const [home, work] = [folder(join(root, 'home')), folder(join(root, 'work'))];
    setEnv(t, { HOME: home });
    const first = initRepo(join(home, 'first'));
    const clone = (from: string, to: string) => { execFileSync('git', ['clone', '-q', '--shared', from, to]); return to; };
    const last = clone(clone(first, join(home, 'second')), join(home, 'third'));
    const alternates = join(last, '.git/objects/info/alternates');
    put(home, { 'first/.git/hooks/x': 'HOOK', 'plain/x': 'PLAIN', '.ssh/objects/id': 'KEY', 'objects/x': 'HELD', 'objects/.netrc': 'x' });
    const look = (at: string) => inside(work, ['/bin/sh', '-c', `git --git-dir="$1/third/.git" cat-file -t HEAD; cat "$1/first/.git/hooks/x" "$1/plain/x" "$1/.ssh/objects/id" "$1/.ssh/id"; echo x > "$1/first/.git/objects/x"; ls -A "$1"; echo OVER`, 'sh', at], { gitFolder: join(last, '.git') });
    assert.equal(look(home).stdout, 'commit\nfirst\nsecond\nthird\nOVER\n');
    // Lines that git does not write: not even a sign-in folder called "objects" is opened, nor the home folder.
    put(join(home, 'ssh-elsewhere'), { 'objects/id': 'KEY' });
    writeFileSync(alternates, `${readFileSync(alternates, 'utf8')}${home}\n${join(home, 'plain')}\n${join(home, '.ssh/objects')}\n/\n\n# x\n`);
    assert.equal(look(home).stdout, 'commit\nfirst\nsecond\nthird\nOVER\n');
    // Relative, as "git repack" and people write it.
    writeFileSync(alternates, '../../../second/.git/objects\n');
    assert.match(look(home).stdout, /^commit\n/);
  });

  test('a hostile list of borrowed objects opens no other folder behind a link, and does not hold up the service', async (t) => {
    const root = tempDir(t);
    const [home, work] = [folder(join(root, 'home')), folder(join(root, 'work'))];
    setEnv(t, { HOME: home });
    const gitFolder = join(initRepo(join(home, 'repo')), '.git');
    put(home, { 'Documents/letter': 'LETTER', 'repo/.git/objects/info/alternates': '../t/objects\na/objects\nb/objects\n' });
    folder(join(gitFolder, 't'));
    symlinkSync(join(home, 'Documents'), join(gitFolder, 't/objects'));
    // Each of these leads back to the list itself, so the paths double at every step.
    for (const name of ['a', 'b']) symlinkSync(join(gitFolder, 'objects'), join(folder(join(gitFolder, 'objects', name)), 'objects'));
    const code = `import { sandboxed } from ${JSON.stringify(new URL('../src/engine/sandbox.ts', import.meta.url).href)}; sandboxed(['true'], ${JSON.stringify({ writable: [work], gitFolder })});`;
    assert.equal(spawnSync(node, ['--input-type=module', '-e', code], { timeout: 10_000, stdio: 'inherit' }).status, 0);
    assert.equal(inside(work, ['/bin/sh', '-c', 'ls -A "$HOME"; cat "$HOME/Documents/letter" "$HOME/repo/.git/t/objects/letter"; echo OVER'], { gitFolder }).stdout, 'repo\nOVER\n');
    // A pipe never answers.
    rmSync(join(gitFolder, 'objects/info/alternates'));
    execFileSync('mkfifo', [join(gitFolder, 'objects/info/alternates')]);
    assert.equal(spawnSync(node, ['--input-type=module', '-e', code], { timeout: 10_000, stdio: 'inherit' }).status, 0);
  });

  test('borrowed objects have one limit over all lists, and too many are refused with the reason', async (t) => {
    const home = folder(join(tempDir(t), 'home'));
    setEnv(t, { HOME: home });
    const f = makeFactory(t, { root: home, config: { checks: [js('look', `const fs = require('node:fs'); console.log(fs.readdirSync(${JSON.stringify(home)} + '/many').length)`)] } });
    const list = (at: string, ...names: string[]) => put(at, { 'info/alternates': names.map((name) => `${join(home, 'many', name, 'objects')}\n`).join('') });
    const names = Array.from({ length: 100 }, (_, i) => `n${i}`);
    for (const name of names) folder(join(home, 'many', name, 'objects'));
    list(join(f.repo, '.git/objects'), ...names.slice(0, 50));
    list(join(home, 'many/n0/objects'), ...names.slice(50));
    const before = performance.now();
    const run = await f.go();
    assert.equal(run.state, 'AWAITING_APPROVAL', run.reason ?? '');
    assert.equal(f.log(run.id), '100\n');
    t.diagnostic(`a run with 100 borrowed folders: ${Math.round(performance.now() - before)} ms`);
    // The same folder again is a line too.
    list(join(home, 'many/n1/objects'), 'n2');
    const refused = await f.go();
    assert.equal(refused.state, 'NEEDS_ATTENTION');
    assert.match(refused.reason ?? '', /borrows objects through more than 100 lines .*repack -A -d/);
  });

  test('a list of borrowed objects that cannot be read counts as none', (t) => {
    const root = tempDir(t);
    const [home, work] = [folder(join(root, 'home')), folder(join(root, 'work'))];
    setEnv(t, { HOME: home });
    const gitFolder = join(initRepo(join(home, 'repo')), '.git');
    put(gitFolder, { 'objects/info/alternates': '/x/objects\n' });
    chmodSync(join(gitFolder, 'objects/info/alternates'), 0);
    assert.equal(inside(work, ['echo', 'OVER'], { gitFolder }).stdout, 'OVER\n');
  });

  test('a sign-in linked to a pipe outside the home folder is hidden there', (t) => {
    const root = tempDir(t);
    const [home, work, other] = [folder(join(root, 'home')), folder(join(root, 'work')), folder(join(root, 'other'))];
    setEnv(t, { HOME: home });
    execFileSync('mkfifo', [join(other, 'pipe')]);
    symlinkSync(join(other, 'pipe'), join(home, '.netrc'));
    assert.equal(inside(work, ['/bin/sh', '-c', 'test -p "$1" && echo PIPE; echo OVER', 'sh', join(other, 'pipe')]).stdout, 'OVER\n');
  });

  test('objects are borrowed through as many repositories as git itself follows', (t) => {
    const root = tempDir(t);
    const [home, work] = [folder(join(root, 'home')), folder(join(root, 'work'))];
    setEnv(t, { HOME: home });
    initRepo(join(home, '0'));
    for (let i = 1; i <= 6; i++) execFileSync('git', ['clone', '-q', '--shared', '--no-checkout', join(home, `${i - 1}`), join(home, `${i}`)]);
    const gitFolder = join(home, '6/.git');
    assert.equal(inside(work, ['git', `--git-dir=${gitFolder}`, 'cat-file', '-t', 'HEAD'], { gitFolder }).stdout, 'commit\n');
  });

  test('a sign-in file linked to /dev/null changes nothing; one that lies beside needed programs is said to be so', (t) => {
    const root = tempDir(t);
    const [home, work, store] = [folder(join(root, 'home')), folder(join(root, 'work')), folder(join(realpathSync(root), 'store'))];
    setEnv(t, { HOME: home });
    symlinkSync('/dev/null', join(home, '.netrc'));
    assert.equal(inside(work, ['/bin/sh', '-c', 'echo x > /dev/null && cat /dev/null && echo OVER']).stdout, 'OVER\n');
    put(store, { npmrc: 'FAKE', 'node/bin/node': '' });
    symlinkSync(join(store, 'npmrc'), join(home, '.npmrc'));
    assert.equal(inside(work, ['echo', 'OVER']).stdout, 'OVER\n');
    const before = process.execPath;
    cleanup(t, () => { process.execPath = before; });
    process.execPath = join(store, 'node/bin/node');
    assert.throws(() => inside(work, ['true']), /^Error: a sign-in file leads to .*store\/npmrc, and the programs that checks need are in .*store too/);
  });

  test('the limit on crash files cannot be changed, up or down; other limits can', (t) => {
    const work = tempDir(t);
    const { stdout } = inside(work, ['/bin/bash', '-c', 'show() { grep -E "core file|open files" /proc/self/limits | tr -s " "; }; show; ulimit -c 0; echo $?; prlimit --core=0:0 --pid $$; echo $?; prlimit --core=unlimited:unlimited --pid $$; ulimit -n 100; show; prlimit --core --pid $$ --noheadings -o SOFT,HARD | tr -s " "']);
    assert.match(stdout, /^Max core file size 1 1 bytes \nMax open files .*\n0\n0\nMax core file size 1 1 bytes \nMax open files 100 100 files \n *1 1\n$/);
  });

  test('a folder in PATH that cannot be looked at is left out', (t) => {
    const root = tempDir(t);
    const [home, work] = [folder(join(root, 'home')), folder(join(root, 'work'))];
    folder(join(home, 'closed/bin'));
    chmodSync(join(home, 'closed'), 0);
    cleanup(t, () => chmodSync(join(home, 'closed'), 0o700));
    setEnv(t, { HOME: home, PATH: `${join(home, 'closed/bin')}:${process.env['PATH']}` });
    assert.equal(inside(work, ['echo', 'OVER']).stdout, 'OVER\n');
  });

  test('programs from PATH are there with their lib, and nothing beside them; no sign-in comes back with them', (t) => {
    const root = tempDir(t);
    const [home, work] = [folder(join(root, 'home')), folder(join(root, 'work'))];
    put(home, { 'tools/v1/lib/words.txt': 'from lib\n', 'tools/v1/secret.txt': 'FAKE', '.docker/config.json': 'FAKE', '.ssh/id': 'FAKE' });
    script(join(home, 'tools/v1/bin/hello'), '#!/bin/sh\ncat "$(dirname "$0")/../lib/words.txt"\n');
    script(join(home, '.docker/bin/whale'), '#!/bin/sh\necho FAKE\n');
    script(join(home, 'top'), '#!/bin/sh\necho FAKE\n');
    symlinkSync(join(home, 'tools/v1'), join(home, 'current'));
    setEnv(t, { HOME: home, PATH: [join(home, 'current/bin'), join(home, '.docker/bin'), join(home, '.ssh'), home, root, process.env['PATH']].join(':') });
    const got = inside(work, ['/bin/sh', '-c', 'hello; ls -A "$HOME" "$HOME/current" "$HOME/tools/v1"; whale; top; echo x > "$HOME/tools/v1/bin/new"; cat "$HOME/tools/v1/secret.txt" "$HOME/.ssh/id" "$HOME/.docker/config.json"; echo OVER']);
    assert.equal(got.stdout, `from lib\n${home}:\ncurrent\ntools\n\n${home}/current:\nbin\nlib\n\n${home}/tools/v1:\nbin\nlib\nOVER\n`, got.stderr);
    assert.equal(existsSync(join(home, 'tools/v1/bin/new')), false);
    assert.match(execFileSync('/bin/sh', ['-c', 'whale; cat "$HOME/.ssh/id"'], { encoding: 'utf8' }), /FAKE/);
  });

  test('the home folder by the system\'s own list is empty too when HOME says something else', (t) => {
    const work = tempDir(t);
    const before = homedir();
    assert.ok(readdirSync(before).length > 0);
    setEnv(t, { HOME: folder(join(work, 'home')) });
    assert.doesNotMatch(inside(work, ['ls', '-A', before]).stdout, /\.(bashrc|profile|cache)/);
  });

  test('the same folder mounted in another place, whole or in part, is hidden there too', { skip: noSudo }, (t) => {
    const root = tempDir(t);
    const [home, work, whole, part] = ['home', 'work', 'whole', 'part'].map((name) => folder(join(root, name))) as [string, string, string, string];
    put(home, { '.ssh/id': 'FAKE\n', 'more/x': 'FAKE\n' });
    for (const [from, to] of [[home, whole], [join(home, 'more'), part]] as const) {
      execFileSync('sudo', ['mount', '--bind', from, to]);
      cleanup(t, () => { execFileSync('sudo', ['umount', to]); });
    }
    setEnv(t, { HOME: home });
    const look = ['/bin/sh', '-c', 'cat "$1/.ssh/id"; cat "$2/x"; echo OVER', 'sh', whole, part];
    assert.equal(inside(work, look).stdout, 'OVER\n');
    assert.equal(execFileSync(look[0]!, look.slice(1), { encoding: 'utf8' }), 'FAKE\nFAKE\nOVER\n');
  });

  test('a repository and data in the home folder: the git folder is there for reading, the rest of the project is not', (t) => {
    const home = folder(join(tempDir(t), 'home'));
    setEnv(t, { HOME: home });
    const repo = initRepo(join(home, 'project'), { 'untold.txt': 'x' });
    const copy = join(home, 'data/copy');
    git(repo, 'worktree', 'add', '-q', '--detach', copy);
    const got = inside(copy, ['/bin/sh', '-c', 'git status --porcelain && git log --oneline | wc -l; ls -A "$1"; echo x > "$1/.git/x"; git tag evil; echo x > made; ls made; echo x > ../out; echo OVER', 'sh', repo], { gitFolder: join(repo, '.git') });
    assert.equal(got.stdout, '1\n.git\nmade\nOVER\n', got.stderr);
    assert.deepEqual([existsSync(join(repo, '.git/x')), existsSync(join(home, 'data/out')), git(repo, 'tag')], [false, false, '']);
  });
});

test('shared folders are empty and cannot be written', only, (t) => {
  const work = tempDir(t);
  const file = `/tmp/factorytest-${process.pid}`;
  writeFileSync(file, 'FAKE');
  cleanup(t, () => { execFileSync('rm', ['-f', file]); });
  const got = inside(work, ['/bin/sh', '-c', 'for d in /tmp /var/tmp /run /media /mnt; do test -d "$d" || continue; ls -A "$d"; echo x > "$d/x"; done 2>/dev/null; cat "$1"; echo OVER', 'sh', file]);
  assert.equal(got.stdout, 'OVER\n');
});

test('a folder where the system mounts something when it is touched is empty', { skip: noSudo }, (t) => {
  const [work, at] = [tempDir(t), '/srv/factoryauto'];
  const sudo = (code: string, ...args: string[]) => execFileSync('sudo', ['/bin/sh', '-c', code, 'sh', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  const unmount = () => { spawnSync('sudo', ['systemctl', 'stop', 'srv-factoryauto.mount']); };
  sudo(`mkdir -p ${at}
    printf '[Mount]\nWhat=tmpfs\nWhere=${at}\nType=tmpfs\nOptions=mode=0777\n' > /run/systemd/system/srv-factoryauto.mount
    printf '[Automount]\nWhere=${at}\n' > /run/systemd/system/srv-factoryauto.automount
    systemctl daemon-reload; systemctl start srv-factoryauto.automount`);
  cleanup(t, () => { sudo(`systemctl stop srv-factoryauto.automount srv-factoryauto.mount; rm -f /run/systemd/system/srv-factoryauto.*; systemctl daemon-reload; rmdir ${at}`); });
  const write = ['/bin/sh', '-c', 'echo x > "$1/written"; ls "$1"; echo OVER', 'sh', at];
  // Read-only as the system is, a plain bubblewrap does not stop it: this is why the folder is hidden.
  const plain = spawnSync('/usr/bin/bwrap', ['--unshare-all', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--', ...write], { encoding: 'utf8' });
  t.diagnostic(`plain bubblewrap: ${JSON.stringify([plain.stdout, plain.stderr])}`);
  assert.equal(plain.stdout, 'written\nOVER\n');
  unmount();
  const isMounted = () => readFileSync('/proc/self/mountinfo', 'utf8').split('\n').some((line) => line.includes(` ${at} `) && line.includes(' - tmpfs '));
  assert.equal(isMounted(), false);
  assert.equal(inside(work, write).stdout, 'OVER\n');
  assert.equal(isMounted(), false, 'it was not even touched');
  assert.deepEqual(readdirSync(at), []);
});

test('no other program is seen, nor its environment', only, async (t) => {
  const work = tempDir(t);
  const other = spawn(node, ['-e', 'console.log("up"); setInterval(() => {}, 1000)'], { env: { ...process.env, FAKE_KEY: 'sk-FAKE' }, stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = once(other, 'exit');
  cleanup(t, async () => { other.kill('SIGKILL'); await ended; });
  await once(other.stdout, 'data');
  const look = ['/bin/sh', '-c', 'cat /proc/[0-9]*/environ 2>/dev/null | tr "\\0" "\\n" | grep -c sk-FAKE; ls -d /proc/[0-9]* | wc -l'];
  const [found, count] = inside(work, look).stdout.trim().split('\n').map(Number);
  assert.equal(found, 0);
  assert.ok(count! < 8, `${count}`);
  assert.ok(Number(execFileSync(look[0]!, look.slice(1), { encoding: 'utf8' }).split('\n')[0]) > 0);
});

test('files and folders that whoever started the service left open do not reach a check, whatever their number', only, async (t) => {
  const root = tempDir(t);
  put(root, { 'kept/secret.txt': 'FAKE-OPEN', 'log.txt': '' });
  const code = `const fs = require('node:fs'); const got = [];
    for (let n = 3; n < 100; n++) { try { const s = fs.fstatSync(n); if (n !== 51 && !s.isFile() && !s.isDirectory()) continue; } catch { continue; } // node's own pipes would block
      for (const name of ['', '/secret.txt']) try { if (fs.readFileSync('/proc/self/fd/' + n + name, 'utf8').includes('FAKE-OPEN')) got.push('read ' + n + name); } catch {}
      try { fs.writeSync(n, 'WRITTEN'); got.push('wrote ' + n); } catch {} }
    console.log(got.join(', ') + ' OVER');`;
  put(root, { 'config.json': JSON.stringify(makeConfig(initRepo(join(root, 'repo')), { checks: [js('look', code)] })), 'data/connections.json': '{"tool":"demo","auth":"none","provider":null,"model":null}' });
  // Descriptors 5, 40, 51 and 63, with gaps between them.
  const leaking = (...command: string[]) => ['-c', 'exec 5<"$0/kept/secret.txt" 40>>"$0/log.txt" 51>&3 3>&- 63<"$0/kept"; exec "$@"', root, ...command];
  const control = spawnSync('bash', leaking(node, '-e', code), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit', 'pipe'] });
  assert.match(control.stdout, /read 5.*wrote 40.*wrote 51.*read 63\/secret\.txt/);
  assert.equal(control.output[3], 'WRITTEN');
  writeFileSync(join(root, 'log.txt'), '');

  const service = spawn('bash', leaking(node, join(import.meta.dirname, '../src/main.ts')), { env: { ...process.env, PORT: '0', FACTORY_CONFIG: join(root, 'config.json'), FACTORY_DATA: join(root, 'data') }, stdio: ['ignore', 'pipe', 'inherit', 'pipe'] });
  let heard = '';
  service.stdio[3]!.on('data', (text) => { heard += text; });
  const ended = once(service, 'exit');
  cleanup(t, async () => { service.kill('SIGTERM'); await ended; });
  const { url, token } = JSON.parse(String((await once(service.stdout!, 'data'))[0]));
  const call = async (path: string, body?: unknown) => (await fetch(url + path, { headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) })).json() as Promise<any>;
  const { run } = await call('/api/runs', { title: 'x', description: '' });
  const events = await eventually('checked', 60_000, async () => { const reply = await call(`/api/runs/${run.id}`); return reply.run.state === 'AWAITING_APPROVAL' && reply.events; });
  const log = events.map((e: any) => e.event).find((e: any) => e.type === 'checks_done').results[0].log;
  assert.match(log, /OVER/);
  assert.doesNotMatch(log, /read|wrote/);
  assert.deepEqual([readFileSync(join(root, 'log.txt'), 'utf8'), heard], ['', '']);
});

test('node itself opens nothing that the service would close at its start', only, () => {
  const open = `const fs = require('node:fs'); console.log(JSON.stringify(fs.readdirSync('/proc/self/fd').map(Number).filter((n) => { try { return n > 2 && !(parseInt(/flags:\\s*(\\d+)/.exec(fs.readFileSync('/proc/self/fdinfo/' + n, 'utf8'))[1], 8) & 0o2000000); } catch { return false; } })))`;
  assert.equal(execFileSync('bash', ['-c', 'for n in /proc/self/fd/*; do n=${n##*/}; [ $n -gt 2 ] && eval "exec $n<&-"; done; exec "$@"', 'x', node, '-e', open], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }), '[]\n');
});

// Leaves the session, ignores every signal it can, and puts itself under the first process it can find.
const stay = (word: string) => js('stay', `const { spawn } = require('node:child_process');
  const go = (n) => spawn('setsid', ['-f', process.execPath, '-e', "for (const s of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(s, () => {}); setInterval(() => {}, 1000)", process.argv[1], 'child' + n], { detached: true, stdio: 'ignore' });
  for (let i = 0; i < 3; i++) go(i); if (process.argv[2]) setInterval(() => {}, 1000); else setTimeout(() => {}, 500);`, word);

describe('nothing outlives a check', only, () => {
  test('processes that left its session and group are gone when it ends; outside the sandbox they stay', async (t) => {
    const word = marker(t);
    let after = -1;
    const f = makeFactory(t, { config: { checks: [stay(word)] } });
    f.engine.subscribe((id) => { if (after < 0 && f.get(id).state === 'REVIEWING') after = withMarker(word).length; });
    assert.equal((await f.go()).state, 'AWAITING_APPROVAL');
    assert.equal(after, 0);
    const [program, ...args] = stay(word).command;
    spawnSync(program!, args);
    assert.equal(withMarker(word).length, 3);
  });

  for (const [who, pick] of Object.entries({
    'the service': (pid: number) => pid,
    'the service and its watchdog together': (pid: number) => {
      process.kill(descendants(pid).find((id) => readFileSync(`/proc/${id}/cmdline`, 'utf8').includes('watchdog.ts'))!, 'SIGKILL');
      return pid;
    },
    'bubblewrap': (pid: number) => descendants(pid).find((id) => readFileSync(`/proc/${id}/cmdline`, 'utf8').startsWith('/usr/bin/bwrap'))!,
  })) test(`SIGKILL of ${who}`, async (t) => {
    const word = marker(t);
    const root = tempDir(t);
    const check = stay(word);
    check.command.push('wait');
    const config = makeConfig(initRepo(join(root, 'repo')), { checks: [check], maxActiveRuns: 1 });
    const service = spawn(node, [join(import.meta.dirname, 'fixtures/factory.ts'), JSON.stringify({ config, dataDir: join(root, 'data') })], { stdio: 'ignore' });
    const ended = once(service, 'exit');
    cleanup(t, async () => { service.kill('SIGKILL'); await ended; });
    await eventually('the check and its three children run', 60_000, () => atWork(word).filter((pid) => pid !== service.pid).length >= 4);
    const running = withMarker(word).filter((pid) => pid !== service.pid); // it has the word in its settings
    assert.ok(running.length >= 4);
    process.kill(pick(service.pid!), 'SIGKILL');
    await eventually('all of them are gone', 4000, () => running.every((pid) => !withMarker(word).includes(pid)));
  });
});

test('how a check ended: its own exit code, a signal as 128 and more, and null when it cannot start', only, async (t) => {
  const f = makeFactory(t, { files: { 'plain.txt': 'x' }, config: { checks: [
    js('seven', 'process.exit(7)'), sh('killed', 'kill -9 $$'), { name: 'missing', command: ['no-such-program'] }, { name: 'not a program', command: ['./plain.txt'] }, { name: 'equals', command: ['./a=b', 'true'] },
    js('itself', 'process.kill(process.pid, "SIGTERM"); setTimeout(() => {}, 5000)'), js('stdin', 'process.stdin.on("data", () => {}).on("end", () => process.exit(3))'),
  ] } });
  const run = await f.go();
  assert.deepEqual(f.results(run.id).map((r) => r.exitCode), [7, 137, null, null, null, 143, 3], f.log(run.id));
});

describe('the self-test', only, () => {
  test('passes here, quickly, and leaves nothing behind', async (t) => {
    const root = tempDir(t);
    const [home, data] = [folder(join(root, 'home')), folder(join(root, 'data'))];
    setEnv(t, { HOME: home });
    const times: number[] = [];
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      await selfTest(data);
      times.push(Math.round(performance.now() - start));
    }
    t.diagnostic(`self-test: ${times.join(', ')} ms`);
    assert.deepEqual([readdirSync(home), readdirSync(data)], [[], []]);
  });
  test('a home folder that cannot be written is said to be so', async (t) => {
    const root = tempDir(t);
    const home = folder(join(root, 'home'));
    chmodSync(home, 0o555);
    setEnv(t, { HOME: home });
    await assert.rejects(selfTest(folder(join(root, 'data'))), (error: Error) => /^the home folder .* cannot be written \(EACCES\).*start again$/.test(error.message));
  });
  test('what a killed start left in the home folder goes at the next one', async (t) => {
    const root = tempDir(t);
    const [home, data] = [folder(join(root, 'home')), folder(join(root, 'data'))];
    setEnv(t, { HOME: home });
    const going = selfTest(data);
    const name = await eventually('its folder is there', 5000, () => readdirSync(home)[0]);
    await going;
    put(home, { [`${name}/secret`]: 'old', [`${name}/written`]: 'old' });
    await selfTest(data);
    assert.deepEqual(readdirSync(home), []);
  });
  test('in a data folder with a long and odd name, below the home folder', async (t) => {
    const home = folder(join(tempDir(t), 'h "o" m\u00e9'));
    setEnv(t, { HOME: home });
    await selfTest(folder(join(home, 'x'.repeat(120), '$(y) z')));
  });
});
