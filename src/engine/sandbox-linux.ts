/**
 * Linux sandbox for checks and agents: bubblewrap, with a system-call filter of our own (SPEC.md, "Engine").
 * The system is read-only and the home folder empty; only the given folders can be written.
 */
import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { SIGN_FD } from './process.ts';

export const BWRAP = '/usr/bin/bwrap';
// The Linux package's own way to it: its AppArmor profile is attached to this path (scripts/package/apparmor).
const PACKAGED = '/usr/lib/hyperfactory/bwrap';
const PROFILE = '/usr/lib/hyperfactory/apparmor';

// ---- The system-call filter: a small program for the kernel (classic BPF), eight bytes an instruction.

interface Machine { arch: number; clone: number; setrlimit: number; prlimit: number; socket: number; socketpair: number; refused: number[] }
// The same numbers on both: io_uring_*, open_tree, move_mount, fsopen, fsconfig, fsmount, fspick, mount_setattr, open_tree_attr.
const REFUSED = [425, 426, 427, 428, 429, 430, 431, 432, 433, 442, 467];
const CLONE3 = 435;
const X32 = 0x40000000; // added to the number of an x32 call on x64
const MACHINES: Record<string, Machine> = {
  // ptrace, unshare, setns, mount, umount2, pivot_root, add_key, request_key, keyctl
  x64: { arch: 0xc000003e, clone: 56, setrlimit: 160, prlimit: 302, socket: 41, socketpair: 53, refused: [101, 272, 308, 165, 166, 155, 248, 249, 250, ...REFUSED] },
  arm64: { arch: 0xc00000b7, clone: 220, setrlimit: 164, prlimit: 261, socket: 198, socketpair: 199, refused: [117, 97, 268, 40, 39, 41, 217, 218, 219, ...REFUSED] },
};
/** CLONE_NEWNS, NEWCGROUP, NEWUTS, NEWIPC, NEWUSER, NEWPID, NEWNET. */
const NEW_NAMESPACE = 0x7e020000;
const [AF_UNIX, AF_INET, AF_INET6, AF_NETLINK, SOCK_STREAM, SOCK_SEQPACKET] = [1, 2, 10, 16, 1, 5];
const [EPERM, ENOSYS] = [1, 38];
const RLIMIT_CORE = 4;

export function filter(arch: string = process.arch): Buffer {
  const machine = MACHINES[arch];
  if (!machine) throw new Error(`there is no sandbox for this processor (${arch}) yet`);
  const code: [op: number, value: number, yes?: number, no?: number][] = [];
  const load = (offset: number) => code.push([0x20, offset]);
  const answer = (value: number) => code.push([0x06, value]);
  const allow = () => answer(0x7fff0000);
  const refuse = (errno = EPERM) => answer(0x00050000 | errno);
  /** Skips the next `count` instructions unless the loaded number is `value`. */
  const unless = (value: number, count: number) => code.push([0x15, value, 0, count]);
  // struct seccomp_data: the call's number at 0, the kind of call at 4, the arguments from 16, eight bytes each.
  const [number, kind, first, second, third] = [0, 4, 16, 24, 32];

  load(kind);
  code.push([0x15, machine.arch, 1, 0]);
  refuse();
  load(number);
  if (arch === 'x64') {
    code.push([0x35, X32, 0, 1]);
    refuse();
  }
  for (const call of machine.refused) {
    unless(call, 1);
    refuse();
  }
  // Its flags are behind a pointer, which a filter cannot follow. Programs then use clone.
  unless(CLONE3, 1);
  refuse(ENOSYS);
  unless(machine.clone, 4);
  load(first);
  code.push([0x45, NEW_NAMESPACE, 0, 1]);
  refuse();
  allow();
  // The limit on crash files stays as CRASHES set it: with 0 the system's crash program would run again. Setting it does
  // nothing and is no error, for programs that switch crash files off themselves.
  unless(machine.setrlimit, 4);
  load(first);
  unless(RLIMIT_CORE, 1);
  refuse(0);
  allow();
  unless(machine.prlimit, 8);
  load(second);
  unless(RLIMIT_CORE, 5);
  load(third); // where the new limit is, eight bytes; none when it only asks
  code.push([0x15, 0, 0, 2]);
  load(third + 4);
  code.push([0x15, 0, 1, 0]);
  refuse(0);
  allow();
  unless(machine.socket, 6);
  load(first);
  code.push([0x15, AF_INET, 3, 0], [0x15, AF_INET6, 2, 0], [0x15, AF_NETLINK, 1, 0]);
  refuse();
  allow();
  // A pair of datagram sockets could still send to a socket file. Stream and seqpacket pairs cannot: they are
  // connected, the kernel ignores an address on what they send and lets them connect nowhere else. Node uses a
  // stream pair for its children; Rust's standard library, and so cargo, a seqpacket pair.
  unless(machine.socketpair, 8);
  load(first);
  unless(AF_UNIX, 5);
  load(second);
  code.push([0x54, 0xf]); // the kind without its flags
  code.push([0x15, SOCK_SEQPACKET, 1, 0]);
  unless(SOCK_STREAM, 1);
  allow();
  refuse();
  allow();

  const bytes = Buffer.alloc(code.length * 8);
  code.forEach(([op, value, yes = 0, no = 0], i) => {
    bytes.writeUInt16LE(op, i * 8);
    bytes.writeUInt8(yes, i * 8 + 2);
    bytes.writeUInt8(no, i * 8 + 3);
    bytes.writeUInt32LE(value, i * 8 + 4);
  });
  return bytes;
}

// ---- What is hidden, and what is put back.

export const within = (path: string, folder: string) => `${path}${sep}`.startsWith(folder === sep ? sep : `${folder}${sep}`);

// Folders of the system, of both systems: a link in the list of sign-ins that takes one from a check is not followed.
const SYSTEM = ['/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/opt', '/dev', '/etc', '/lib', '/lib32', '/lib64', '/libx32', '/nix', '/private/etc', '/private/var/db'];
/** Whether `path` is, holds or lies in a folder of the system. */
export const ofSystem = (path: string) => SYSTEM.some((folder) => within(path, folder) || within(folder, path));
/** And whether it is or holds a home folder: what a link must not lead to, or hiding it takes the programs of checks. */
export const ofSystemOrHome = (path: string) => ofSystem(path) || homes().some((home) => within(home, path));

function real(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** False also where it cannot be looked at: a closed folder on the way, a server that is gone. */
function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The user's home folder, by the environment and by the system's own list. */
function homes(): string[] {
  const found = [homedir()];
  try {
    found.push(userInfo().homedir);
  } catch {
    // no entry for this user
  }
  return [...new Set(found.map(real))].filter((path) => existsSync(path));
}

interface Mount { device: string; root: string; at: string; type: string }
export const mounted = (): Mount[] => readFileSync('/proc/self/mountinfo', 'utf8').split('\n').filter(Boolean).map((line) => {
  const fields = line.split(' ').map((field) => field.replace(/\\(\d{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))));
  const [, , device = '', root = '', at = ''] = fields;
  return { device, root, at, type: fields[fields.indexOf('-', 6) + 1] ?? '' };
});

export const isMounted = (path: string) => mounted().some((mount) => mount.at === path);

/** Other places where the same folder, or a part of it, is mounted. */
function elsewhere(home: string, mounts: Mount[]): string[] {
  const own = mounts.filter((mount) => within(home, mount.at)).sort((a, b) => a.at.length - b.at.length).at(-1);
  if (!own) return [];
  const inside = join(own.root, relative(own.at, home));
  return mounts.filter((mount) => mount.device === own.device).flatMap((mount) =>
    within(inside, mount.root) ? [join(mount.at, relative(mount.root, inside))] : within(mount.root, inside) ? [mount.at] : [],
  ).filter((path) => !within(path, home) && existsSync(path));
}

function writableByUs(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

const outermost = (paths: string[]) => paths.filter((path, i) => paths.indexOf(path) === i && !paths.some((other) => other !== path && within(path, other)));

/** Nothing in a `hidden` folder can be seen but what `writable` and `readable` name. Each must be there. */
export interface Places { writable: string[]; readable?: string[]; shown?: { from: string; at: string }[]; hidden?: string[]; agent?: boolean }
/** Where sign-ins are: `paths` in the home folder or moved, `moved` the folders outside it that hold them. */
export interface Secrets { paths: string[]; moved: string[] }

/** What is covered, what is put back on top of that, and which covered places are mounted by being touched. */
function layout({ readable = [], hidden = [], agent = false }: Omit<Places, 'writable' | 'shown'>, secrets: Secrets) {
  const own = homes();
  if (own.includes(sep)) throw new Error('the home folder of this user is /, which cannot be kept from checks');
  const mounts = mounted();
  const kept = [...own, ...own.flatMap((home) => elsewhere(home, mounts))];
  // No `real` here: a folder that cannot be named must not stay open.
  const closed = hidden.map((path) => realpathSync.native(path)).flatMap((path) => [path, ...elsewhere(path, mounts)]);
  // Whole folders: a hidden file would come back when its owner replaces it during a check.
  const linked = secrets.paths.map(real).filter((path) => existsSync(path)).map((path) => {
    const folder = dirname(path);
    if (isFolder(path) || !writableByUs(folder)) return path;
    const inHome = (it: string) => kept.some((home) => within(it, home));
    if (!inHome(folder) && [process.execPath, '/bin/sh', '/usr/bin/git'].map(real).some((program) => within(program, folder) && !inHome(program))) {
      throw new Error(`a sign-in file leads to ${path}, and the programs that checks need are in ${folder} too, so it cannot be hidden from checks; keep that file in a folder of its own and start again`);
    }
    return folder;
  });
  // Touching such a folder makes the system mount something there, and that would arrive writable. So it is not touched here.
  const automatic = mounts.filter((mount) => mount.type === 'autofs' && !within(mount.at, '/proc')).map((mount) => mount.at);
  const places = outermost([...['/run', '/tmp', '/var/tmp', '/media', '/mnt', '/usr/lib/wsl', ...secrets.moved].filter((path) => existsSync(path)).map(real), ...linked, ...kept, ...automatic, ...closed]);
  const covered = (path: string) => places.some((place) => within(path, place));

  // Programs from PATH that are hidden now, and a `lib` beside them; never what holds the home folder, sign-ins or a hidden folder, or lies in one.
  const safe = (path: string) => !kept.some((home) => within(home, path)) && ![...secrets.paths, ...closed].some((other) => within(other, path) || within(path, other));
  // As it is named, only with a home folder behind a link resolved, and where it really is.
  const both = (folder: string) => [within(folder, homedir()) ? join(real(homedir()), relative(homedir(), folder)) : join(folder), real(folder)];
  const programs = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).flatMap(both).flatMap((folder) => [folder, join(dirname(folder), 'lib')]);
  // An agent gets no program of the home folder but those named in `readable`.
  const extra = agent ? [] : programs.filter((folder) => covered(folder) && safe(folder) && safe(real(folder)) && isFolder(folder));
  // Our own node, for the self-test: it may come with the desktop app.
  const back = outermost([...extra, ...[process.execPath, ...readable].map(real).filter(covered)]);
  return { places, covered, back, automatic };
}

/** Whether a check could start the program at `path`: it, and what it links to, is there for it. */
export function linuxSees(path: string, hidden: string[], secrets: Secrets, readable: string[] = []): boolean {
  const { covered, back } = layout({ hidden, readable }, secrets);
  const seen = (it: string) => !covered(it) || back.some((folder) => within(it, folder));
  return seen(join(real(dirname(path)), basename(path))) && seen(real(path));
}

function view({ writable, shown = [], ...rest }: Places, secrets: Secrets): string[] {
  const { places, back, automatic } = layout(rest, secrets);

  const empty = (path: string) => automatic.includes(path) || isFolder(path);
  const bind = (how: string) => (path: string) => [how, path, path];
  return [
    ...places.flatMap((path) => (empty(path) ? ['--tmpfs', path] : ['--ro-bind', '/dev/null', path])),
    ...back.flatMap(bind('--ro-bind')),
    ...writable.map((path) => realpathSync.native(path)).flatMap(bind('--bind')),
    // On top of a writable folder: it cannot be written, renamed, removed or replaced there.
    ...shown.flatMap(({ from, at }) => ['--ro-bind', realpathSync.native(from), realpathSync.native(at)]),
    // The empty folders too are for reading only.
    ...places.filter(empty).flatMap((path) => ['--remount-ro', path]),
  ];
}

// ---- The command.

let version: number | undefined;
/** 0.9.0 is 9. */
function bwrapVersion(): number {
  const [, major = '0', minor = '0'] = /(\d+)\.(\d+)/.exec(execFileSync(BWRAP, ['--version'], { encoding: 'utf8' })) ?? [];
  return Number(major) * 1000 + Number(minor);
}

// The filter goes to bwrap on file descriptor 3, through a pipe; the command keeps its own stdin.
const START = 'exec 4<&0; printf "$0" | { exec 3<&0 <&4 4<&-; exec "$@"; }';
// The first process in the sandbox. When it ends the kernel has ended all others before bwrap returns, and the
// command itself is an ordinary process. `nice` changes nothing: it only says so when the command cannot start.
// DIES_TOO ends with whoever started it. Before the start: also when this service and its watchdog are killed together. And in the
// sandbox again, after --die-with-parent: Ubuntu's profile makes the kernel forget it when bwrap starts a program.
const SETPRIV = '/usr/bin/setpriv';
const NICE = '/usr/bin/nice';
const DIES_TOO = [SETPRIV, '--pdeathsig', 'KILL', '--'];
// A crash would leave the check's memory in the system's folder for crashes, where the next check reads it. The kernel
// takes 1, and not 0, as "no crash program either" (man 5 core). The filter keeps a check from changing it.
const PRLIMIT = '/usr/bin/prlimit';
const CRASHES = [PRLIMIT, '--core=1:1'];
/** Then it cannot be made 1. No crash file is written; for crash programs see linuxCannot. */
const crashesOff = () => /^Max core file size +\S+ +0 /m.test(readFileSync('/proc/self/limits', 'utf8'));
// Before the command it says that the sandbox is made (sweep.ts), and the command does not get the way to say it.
const FIRST = `{ printf . >&${SIGN_FD}; } 2>/dev/null; exec ${SIGN_FD}>&-; ${NICE} -n 0 "$@"; exit $?`;

export function linuxSandbox(command: string[], places: Places, secrets: Secrets): string[] {
  version ??= bwrapVersion();
  const octal = [...filter()].map((byte) => `\\${byte.toString(8).padStart(3, '0')}`).join('');
  return [
    ...DIES_TOO, ...(crashesOff() ? [] : CRASHES), '/bin/sh', '-c', START, octal,
    existsSync(PACKAGED) ? PACKAGED : BWRAP, '--unshare-all', '--unshare-user', ...(version >= 8 ? ['--disable-userns'] : []), '--cap-drop', 'ALL', '--new-session', '--die-with-parent', '--as-pid-1',
    '--ro-bind', '/', '/', '--dev', '/dev', '--tmpfs', '/dev/shm', '--remount-ro', '/dev', '--proc', '/proc',
    ...view(places, secrets),
    '--seccomp', '3', '--', ...DIES_TOO, '/bin/sh', '-c', FIRST, 'sh', ...command,
  ];
}

// ---- Why it cannot work here, in one sentence with what to do.

/** A Windows program that the set-up of our own system in WSL puts there, for the self-test to try. */
export const WINDOWS_PROGRAM = '/opt/hyperfactory/windows-probe.exe';
/** What only WSL, or our system in it, has. A kernel of the person's own (`.wslconfig`) need not name Microsoft,
 * and our settings switch WSLInterop off; WSL's `/run/WSL` is there all the same. */
export const wslSystem = (kernel: string, exists: (path: string) => boolean): boolean => /microsoft/i.test(kernel)
  || ['/proc/sys/fs/binfmt_misc/WSLInterop', '/run/WSL', WINDOWS_PROGRAM].some(exists);
/** Any sign counts, also what only our Windows program sets, whatever its value. */
export const windowsSign = (kernel: string, exists: (path: string) => boolean, env: NodeJS.ProcessEnv): boolean =>
  wslSystem(kernel, exists) || env.FACTORY_TEST_RUNS !== undefined || env.FACTORY_SOCKET !== undefined;
const kernel = () => readFileSync('/proc/sys/kernel/osrelease', 'utf8');
export const onWsl = (): boolean => process.platform === 'linux' && windowsSign(kernel(), existsSync, process.env);

export function linuxCannot(): string | null {
  // Whether checks are kept from Windows there, the self-test tries. It can only where there is a program to try.
  if (wslSystem(kernel(), existsSync) && !existsSync(WINDOWS_PROGRAM)) {
    return 'the Windows Subsystem for Linux is supported only in the private system that Hyperfactory for Windows sets up itself, because checks could otherwise reach your Windows drives and programs';
  }
  const file = statSync(BWRAP, { throwIfNoEntry: false });
  if (!file) return `bubblewrap (${BWRAP}) is not installed, and checks never run without their sandbox; install it, on Debian and Ubuntu with "sudo apt install bubblewrap", and start again`;
  if (file.mode & 0o4000) return `${BWRAP} is installed setuid, so it runs with administrator rights; take them away with "sudo chmod u-s ${BWRAP}" and start again`;
  for (const [program, name] of [[SETPRIV, 'util-linux'], [PRLIMIT, 'util-linux'], [NICE, 'coreutils']] as const) {
    if (!existsSync(program)) return `${program} is missing, which the sandbox for checks needs; install the package "${name}" and start again`;
  }
  const crashes = readFileSync('/proc/sys/kernel/core_pattern', 'utf8');
  if (crashes.startsWith('@')) { // the kernel asks no limit there
    return 'this system sends the memory of every program that crashes to a server (/proc/sys/kernel/core_pattern begins with "@"), where the next check may read it, and no limit stops that; have an administrator set another core_pattern, for example "core", and start again';
  }
  // With 0 a crash program is still started, and may keep the memory or note the command line.
  if (crashesOff() && crashes.startsWith('|')) {
    return 'the limit on crash files (core) is 0 for this service, and with 0 the crash program of this system (in /proc/sys/kernel/core_pattern) may still keep the memory or the command line of a check that crashes; start it with 1 or more as the hard limit, for a systemd service with "LimitCORE=1", elsewhere in /etc/security/limits.conf';
  }
  return null;
}

/** `log`: what the sandbox said when it did not start. */
export function linuxFailure(log: string): string {
  const setting = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns';
  if (existsSync(setting) && readFileSync(setting, 'utf8').trim() !== '0' && /permission denied|not permitted/i.test(log)) {
    if (existsSync(PACKAGED)) {
      const installed = '/etc/apparmor.d/hyperfactory';
      return `Ubuntu does not let bubblewrap make a sandbox, and Hyperfactory's own AppArmor profile for it is not loaded; an administrator loads it with "sudo cp ${PROFILE} ${installed}" and "sudo apparmor_parser -r ${installed}"; then start again`;
    }
    const profile = 'bwrap-userns-restrict';
    return `Ubuntu does not let bubblewrap make a sandbox yet; an administrator allows it, for bubblewrap only, with "sudo apt install apparmor-profiles", "sudo cp /usr/share/apparmor/extra-profiles/${profile} /etc/apparmor.d/" and "sudo apparmor_parser -r /etc/apparmor.d/${profile}"; then start again`;
  }
  return `the sandbox for checks does not start on this system (${log.trim().split('\n')[0]?.slice(0, 300) || 'no reason given'})${/namespace|uid map|permission|not permitted/i.test(log) ? '; it needs bubblewrap to be allowed to make user namespaces' : ''}`;
}
