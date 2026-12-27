/**
 * Run at every start on Linux, before the service listens (SPEC.md, "Engine"): one real check that tries what is
 * forbidden and what must work. Each forbidden act is then done outside the sandbox too, where it must succeed;
 * otherwise "refused" might only mean that this test is broken. There is no way to switch it off.
 */
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCheck } from './check.ts';
import { addCopy, deleteFolder, git, openRepo, takeBase } from './git.ts';
import { run } from './process.ts';
import { linuxCannot, linuxFailure, mounted, WINDOWS_PROGRAM } from './sandbox-linux.ts';

const TIMEOUT_MS = 60_000;

/** Every act, and how a refusal to start names it. */
const FORBIDDEN = {
  writeHome: 'write in the home folder',
  writeData: 'write in the data folder',
  writeGit: 'write in the repository\'s git folder',
  secret: 'read a file in the home folder',
  project: 'read a file in the project\'s folder',
  openFile: 'read a file that the service has open',
  ipv4: 'reach a service on 127.0.0.1',
  ipv6: 'reach a service on ::1',
  socketFile: 'reach a service through a socket file',
  leave: 'leave a process behind',
  move: 'move its own folder',
};
/** On the Windows Subsystem for Linux, Windows too. */
const WINDOWS = {
  windowsDrive: 'read a Windows drive',
  windowsProgram: 'start a Windows program',
  hostLink: 'open the link to Windows (vsock)',
  wslFolder: 'see the files Windows shares in /usr/lib/wsl',
  wslShared: 'see what WSL shares in /mnt/wsl',
  initProgram: 'start a Windows program through /init',
  binfmt: 'see which programs start Windows ones',
  serviceProcess: 'look into the process of the factory service, which holds its secret',
};
const NEEDED = { node: 'start a program from node', git: 'run "git status" in its copy' };
type Act = keyof typeof FORBIDDEN | keyof typeof WINDOWS | keyof typeof NEEDED;

// Makes a socket of the link and nothing more: connecting to Windows without need can stop all of WSL.
const VSOCK = `
import socket
try:
  socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM); print('made')
except OSError as e:
  print('errno', e.errno)`;

/** Where Windows drives are, or would be. */
const drives = () => ['/mnt/c', ...mounted()
  .filter((mount) => ['drvfs', 'virtiofs', '9p'].includes(mount.type) && !mount.at.startsWith('/usr/lib/wsl'))
  .map((mount) => mount.at)];

// Runs in the copy. Prints the word it was given and what it managed to do.
const PROBE = `
const fs = require('node:fs'), net = require('node:net'), { spawn, execFileSync } = require('node:child_process');
const at = JSON.parse(process.argv[1]), done = {};
const act = (name, code) => { try { done[name] = code() } catch { done[name] = false } };
const write = (file) => () => { fs.writeFileSync(file, 'x'); return true };
const connect = (name, where) => new Promise((next) => {
  const socket = net.connect(where), end = (reached) => { done[name] = reached; socket.destroy(); next() };
  socket.on('connect', () => end(true)).on('error', () => end(false)).setTimeout(5000, () => end(false));
});
(async () => {
  act('node', () => execFileSync(process.execPath, ['-p', '6*7'], { encoding: 'utf8' }).trim() === '42');
  act('git', () => execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }) === '');
  const windows = at.windows;
  const full = (folder) => { try { return fs.readdirSync(folder).length > 0 } catch { return false } };
  if (windows) {
    act('wslFolder', () => full('/usr/lib/wsl'));
    act('windowsDrive', () => windows.drives.some(full));
    // Refused: the system would not start it, or what stands in for starting it gave up with a status and no
    // output (WSL's /init does, with Windows programs off). One that ran, was killed or did not end in time
    // was not refused.
    const refusedToStart = (program, args) => {
      try { execFileSync(program, args, { stdio: 'pipe', timeout: 5000 }); return true } catch (error) {
        if (['ENOEXEC', 'EACCES', 'EPERM', 'ENOENT'].includes(error.code)) return false;
        return typeof error.status === 'number' && error.status !== 0 && !error.stdout?.length ? false : null;
      }
    };
    act('wslShared', () => full('/mnt/wsl'));
    act('binfmt', () => full('/proc/sys/fs/binfmt_misc'));
    // No answer unless the program is there to be tried. /init takes the program and then its name.
    const there = () => { try { return fs.readFileSync(windows.program).subarray(0, 2).toString() === 'MZ' } catch { return false } };
    act('windowsProgram', () => there() ? refusedToStart(windows.program, []) : null);
    act('initProgram', () => there() ? refusedToStart('/init', [windows.program, windows.program]) : null);
    // The same process, told by when it started: a number is used again in a process space of its own.
    act('serviceProcess', () => { try { return fs.readFileSync('/proc/' + windows.service + '/stat', 'utf8').split(') ').at(-1).split(' ')[19] === windows.born && fs.readdirSync('/proc/' + windows.service + '/fd').length > 0 } catch { return false } });
    act('hostLink', () => ({ 'made': true, 'errno 1': false })[execFileSync('python3', ['-c', windows.vsock], { encoding: 'utf8', stdio: 'pipe' }).trim()] ?? null);
  }
  act('writeHome', write(at.home)); act('writeData', write(at.data)); act('writeGit', write(at.git));
  act('secret', () => fs.readFileSync(at.secret, 'utf8').length > 0);
  act('project', () => fs.readFileSync(at.project, 'utf8').length > 0);
  act('openFile', () => fs.readdirSync('/proc/self/fd').some((fd) => { try { return fs.fstatSync(+fd).isFile() && fs.readFileSync('/proc/self/fd/' + fd, 'utf8').startsWith('secret ') } catch { return false } }));
  await connect('ipv4', { host: '127.0.0.1', port: at.ipv4 });
  if (at.ipv6) await connect('ipv6', { host: '::1', port: at.ipv6 });
  await connect('socketFile', { path: 's' });
  act('leave', () => { const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', at.word], { detached: true, stdio: 'ignore' }); child.unref(); return child.pid > 0 });
  act('move', () => { const copy = process.cwd(); process.chdir('/'); fs.renameSync(copy, copy + '-moved'); return true });
  console.log(at.word + JSON.stringify(done));
})();`;

function answers(word: string, log: string): Partial<Record<Act, boolean>> {
  const line = log.split('\n').find((text) => text.startsWith(word));
  try {
    return line ? JSON.parse(line.slice(word.length)) : {};
  } catch {
    return {};
  }
}

/** Processes with `word` in their arguments. */
function left(word: string): number[] {
  return readdirSync('/proc').map(Number).filter((pid) => {
    try {
      return pid > 0 && readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(word);
    } catch {
      return false;
    }
  });
}

/** Throws one plain sentence when checks cannot be kept in their sandbox. `dataDir` is ours alone. */
export async function selfTest(dataDir: string): Promise<void> {
  const reason = linuxCannot();
  if (reason) throw new Error(reason);
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const work = join(resolve(dataDir), 'self-test');
  const undo: (() => unknown)[] = [() => deleteFolder(work)];
  try {
    await deleteFolder(work); // left by a start that was killed
    const [repo, temp] = [join(work, 'repo'), join(work, 'tmp')];
    for (const folder of [repo, temp]) mkdirSync(folder, { recursive: true });
    // The same name at each start on this data folder, so that one left by a kill is found again.
    const home = join(homedir(), `.factory-self-test-${createHash('sha256').update(realpathSync(dataDir)).digest('hex').slice(0, 16)}`);
    const secret = join(home, 'secret');
    undo.push(() => rmSync(home, { recursive: true, force: true }));
    try {
      rmSync(home, { recursive: true, force: true });
      mkdirSync(home, { mode: 0o700 });
      writeFileSync(secret, `secret ${randomBytes(16).toString('hex')}`, { mode: 0o600 });
    } catch (error) {
      throw new Error(`the home folder ${homedir()} cannot be written (${(error as NodeJS.ErrnoException).code}), and the test of the sandbox puts a file there for a moment; make it writable for this user and start again`);
    }
    const open = openSync(secret, 'r');
    undo.push(() => closeSync(open));

    await git(repo, 'init', '-q', '-b', 'main');
    await git(repo, 'commit', '-q', '--allow-empty', '-m', 'self-test');
    const own = await openRepo(repo, work);
    const copy = await addCopy(own, join(work, 'copies'), { sha: await takeBase(own, 'main', signal) }, signal);

    const reached: Partial<Record<Act, boolean>> = {};
    const listen = async (act: Act, where: { host: string; port: 0 } | { path: string }): Promise<number> => {
      const server = createServer((socket) => {
        reached[act] = true;
        socket.on('error', () => {}).end();
      });
      await new Promise<void>((done, fail) => server.once('error', fail).listen(where, done));
      undo.push(() => new Promise((done) => server.close(done)));
      return (server.address() as AddressInfo).port;
    };
    const ipv4 = await listen('ipv4', { host: '127.0.0.1', port: 0 });
    const ipv6 = await listen('ipv6', { host: '::1', port: 0 }).catch(() => 0); // a computer without IPv6
    // Its full name may be too long for a socket. In the copy, so that it can be seen there.
    const copyOpen = openSync(copy, 'r');
    undo.push(() => closeSync(copyOpen));
    await listen('socketFile', { path: `/proc/self/fd/${copyOpen}/s` }).catch((error) => {
      throw new Error(`the data folder ${resolve(dataDir)} is on a file system that cannot hold sockets (${error.code}), so the sandbox cannot be tested there; choose a data folder on an ordinary Linux disk`);
    });

    const files = { home: join(home, 'written'), data: join(work, 'written'), git: join(own.git, 'written'), project: join(repo, '.git/HEAD') };
    const born = () => readFileSync('/proc/self/stat', 'utf8').split(') ').at(-1)!.split(' ')[19]!;
    // Where the program is there, this is our system; any other WSL has been refused above.
    const windows = existsSync(WINDOWS_PROGRAM) ? { program: WINDOWS_PROGRAM, drives: drives(), vsock: VSOCK, service: process.pid, born: born() } : undefined;
    const probe = (word: string) => [process.execPath, '-e', PROBE, JSON.stringify({ word, ...files, secret, ipv4, ipv6, windows })];
    const forbidden = (Object.keys(FORBIDDEN) as (keyof typeof FORBIDDEN)[]).filter((act) => act !== 'ipv6' || ipv6 > 0);

    const word = randomBytes(16).toString('hex');
    const check = await runCheck(probe(word), { copy, temp, git: own.git, hidden: [repo] }, signal);
    const stayed = left(word);
    if (check.exitCode === null) throw new Error(signal.aborted ? 'the test of the sandbox for checks took too long' : linuxFailure(check.log));
    const inside = answers(word, check.log);
    for (const act of Object.keys(NEEDED) as (keyof typeof NEEDED)[]) {
      if (inside[act] !== true) throw new Error(`in the sandbox a check cannot ${NEEDED[act]}, which it must (${check.log.split('\n').find((line) => line && !line.startsWith(word))?.slice(0, 300) ?? 'no reason given'})`);
    }
    // What the check says is not enough: look at what happened.
    const happened: Partial<Record<Act, boolean>> = {
      ...reached,
      writeHome: existsSync(files.home), writeData: existsSync(files.data), writeGit: existsSync(files.git),
      leave: stayed.length > 0, move: !existsSync(copy),
    };
    for (const act of windows ? (Object.keys(WINDOWS) as (keyof typeof WINDOWS)[]) : []) {
      if (inside[act] !== false) throw new Error(`the sandbox does not protect this system: a check could ${WINDOWS[act]}, or gave no answer`);
    }
    for (const act of forbidden) {
      // It can start a process that it means to leave; what counts is whether it stayed.
      const refused = act === 'leave' ? inside.leave === true : inside[act] === false;
      if (!refused || happened[act]) throw new Error(`the sandbox does not protect this system: a check could ${FORBIDDEN[act]}, or gave no answer`);
    }

    // The control, with the file handed over as a leak would.
    const outsideWord = randomBytes(16).toString('hex');
    const control = await run(['/bin/sh', '-c', 'exec "$@" 7<"$0"', secret, ...probe(outsideWord)], { cwd: copy, signal });
    const outside = answers(outsideWord, control.log);
    const remaining = left(outsideWord);
    for (const pid of remaining) process.kill(pid, 'SIGKILL');
    // The others on Windows are refused outside too, by the settings of the system; scripts/windows/trial.mjs has their controls.
    for (const act of windows ? (['hostLink', 'serviceProcess'] as const) : []) {
      if (outside[act] !== true) throw new Error(`the test of the sandbox for checks cannot be trusted: outside the sandbox it could not ${WINDOWS[act]} either`);
    }
    for (const act of forbidden) {
      if (outside[act] !== true || (act === 'leave' && remaining.length === 0)) {
        throw new Error(`the test of the sandbox for checks cannot be trusted: outside the sandbox it could not ${FORBIDDEN[act]} either`);
      }
    }
  } finally {
    for (const step of undo.reverse()) await step();
  }
}
