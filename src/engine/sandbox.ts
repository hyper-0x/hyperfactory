/**
 * The sandbox for checks and agents. On Linux: sandbox-linux.ts, and for an agent's internet relay.ts inside and
 * internet.ts outside. On macOS: a Seatbelt profile run by /usr/bin/sandbox-exec.
 *
 * Adapted from Mastra, packages/core/src/workspace/sandbox/native-sandbox/seatbelt.ts
 * (Apache License 2.0, licenses/Apache-2.0-mastra.txt).
 * Changed: no Keychain or trust services; no writes to the shared temp folders, only to the
 * given roots, which cannot themselves be moved or removed; no reading where sign-ins are kept;
 * network denied, or for agents allowed
 * to the internet but not to this computer (and then no reading in the home folder); no options for read-only, extra paths or a shell; no profile
 * marker.
 */
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROXY_PORT } from './relay.ts';
import { linuxSandbox } from './sandbox-linux.ts';

const RELAY = fileURLToPath(new URL('./relay.ts', import.meta.url));

const MACH_SERVICES = [
  'com.apple.distributed_notifications@Uv3',
  'com.apple.logd',
  'com.apple.system.logger',
  'com.apple.system.notification_center',
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.system.opendirectoryd.membership',
  'com.apple.bsd.dirhelper',
];

// Opening a device for writing needs file-write-data as well as file-ioctl.
const DEVICES = ['/dev/null', '/dev/zero', '/dev/random', '/dev/urandom', '/dev/tty'];

// Where sign-ins and keys are kept, in the home folder. Checks may not read them.
const SECRETS = [
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.netrc', '.git-credentials', '.npmrc',
  '.config/gh', '.config/gcloud', '.config/git/credentials',
  '.claude', '.claude.json', '.codex', '.pi', '.local/share/opencode', 'Library/Keychains',
];

/** The same folders where a variable has moved them. */
function movedSecrets(): [string, string][] {
  const { CLAUDE_CONFIG_DIR, CODEX_HOME, XDG_CONFIG_HOME, XDG_DATA_HOME } = process.env;
  const found: [string, string][] = [];
  const add = (base: string | undefined, ...names: string[]) => {
    if (base) for (const name of names) found.push([resolve(base), name]);
  };
  add(CLAUDE_CONFIG_DIR, '');
  add(CODEX_HOME, '');
  add(XDG_CONFIG_HOME, 'gh', 'gcloud', 'git/credentials');
  add(XDG_DATA_HOME, 'opencode');
  return found;
}

// Internet, but nothing on this computer (the factory's server, other local services) and no local sockets
// but DNS. `port` is for a tool that talks to its own server here. Later rules win.
function internet(port: number | undefined): string[] {
  return [
    // ip4: with "ip", [::ffff:127.0.0.1] would get past the localhost rule.
    '(allow network-outbound (remote ip4 "*:*"))',
    '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
    '(deny network-outbound (remote ip "localhost:*"))',
    '(allow system-socket)',
    '(allow mach-lookup (global-name "com.apple.dnssd.service") (global-name "com.apple.SystemConfiguration.configd") (global-name "com.apple.trustd.agent"))',
    ...(port === undefined
      ? []
      : [
          `(allow network-bind network-inbound (local ip "localhost:${port}"))`,
          `(allow network-outbound (remote ip4 "localhost:${port}"))`,
        ]),
  ];
}

/** A path that may not exist yet, with every link in it resolved as far as it does. */
function real(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** An SBPL string: only backslash and double quote are special. */
function quote(path: string): string {
  return `"${path.replace(/[\\"]/g, '\\$&')}"`;
}

// The builder of the profile for one file that its owner rewrites by renaming a temporary file over it.
// Nothing but a plain file may be put there: a link would lead the owner's next write somewhere else.
function replaceableFile(path: string): string[] {
  const file = `(literal ${quote(path)})`;
  // `.auth-*` directly beside it, not deeper. A quote would end the regex early.
  const folder = dirname(path).replace(/[.^$*+?()[\]{}|\\]/g, '\\$&');
  if (folder.includes('"')) throw new Error(`a sign-in folder cannot have a quote in its name: ${dirname(path)}`);
  const temporary = `(regex #"^${folder}/\\.auth-[^/]*$")`;
  return [
    `(allow file-read* file-write* ${file} ${temporary})`,
    `(deny file-write-create (require-all (require-not (vnode-type REGULAR-FILE)) (require-any ${file} ${temporary})))`,
  ];
}

/** The folders above `path`: the way to it has to be looked up even where nothing else may be read. */
function above(path: string): string[] {
  const parent = dirname(path);
  return parent === path ? [] : [parent, ...above(parent)];
}

/**
 * The command to run instead of `command`. `writable` folders must exist; they can be read too, even
 * where reading is otherwise denied. Without `network` there is none. With it the command is an agent,
 * which reads nothing in the home folder or the `closed` folders but `writable`, `readable` and `replaceable` (a sign-in file
 * that is rewritten in place of itself).
 * Nothing in a `hidden` folder can be read or started but what `writable` and `readable` name. Each must be there.
 * An agent on Linux has its way out only when whoever runs the command serves it (`link: serveInternet`); there
 * `loopbackPort` needs no opening, and no `replaceable` file is possible; instead each `shown` file `from` is
 * read, and only read, at `at`, a file that is there in a writable folder.
 */
export function sandboxed(
  command: string[],
  options: { writable: string[]; network?: 'internet'; loopbackPort?: number; readable?: string[]; replaceable?: string[]; shown?: { from: string; at: string }[]; closed?: string[]; hidden?: string[] },
): string[] {
  const moved = movedSecrets();
  // Both spellings: a secret folder may itself be a link to somewhere else.
  const secrets = [...SECRETS.map((name): [string, string] => [homedir(), name]), ...moved].flatMap(([base, name]) => [join(real(base), name), real(join(base, name))]);
  if (process.platform === 'linux') {
    const places = { paths: secrets, moved: moved.map(([base]) => base) };
    if (!options.network) return linuxSandbox(command, options, places);
    // A file shown alone cannot be replaced by renaming another over it, and that is how it is renewed.
    if (options.replaceable?.length) throw new Error('a sign-in file cannot be renewed inside the sandbox on Linux yet: use an API key');
    return linuxSandbox([process.execPath, RELAY, String(PROXY_PORT), ...command], {
      writable: options.writable,
      readable: [...(options.readable ?? []), RELAY],
      shown: options.shown,
      hidden: [...(options.closed ?? []), ...(options.hidden ?? [])],
      agent: true,
    }, places);
  }
  if (process.platform !== 'darwin') throw new Error(`there is no sandbox on ${process.platform}`);
  // Seatbelt matches real paths (/tmp is /private/tmp).
  const roots = options.writable.map((path) => quote(realpathSync.native(path)));
  // Both spellings: what is named may be a link.
  const readable = [...new Set((options.readable ?? []).flatMap((path) => [path, real(path)]))];
  const replaceable = options.replaceable ?? [];
  const agent = options.network === 'internet';
  // No `real` here: a folder that cannot be named must not stay open.
  const hidden = (options.hidden ?? []).map((path) => quote(realpathSync.native(path)));
  const ways = agent || hidden.length
    ? [...options.writable.map((path) => realpathSync.native(path)), ...readable, ...replaceable].flatMap(above)
    : [];
  const profile = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow process-info* (target same-sandbox))',
    '(allow signal (target same-sandbox))',
    `(allow mach-lookup ${MACH_SERVICES.map((name) => `(global-name "${name}")`).join(' ')})`,
    '(allow ipc-posix-shm)',
    '(allow ipc-posix-sem)',
    '(allow user-preference-read)',
    '(allow sysctl-read)',
    ...DEVICES.map((device) => `(allow file-ioctl file-write-data (literal "${device}"))`),
    '(allow file-read*)',
    ...(agent
      ? [
          ...[homedir(), ...(options.closed ?? [])].flatMap((path) => [path, real(path)])
            .map((path) => `(deny file-read* (subpath ${quote(path)}))`),
        ]
      : []),
    ...hidden.map((path) => `(deny file-read* process-exec* (subpath ${path}))`),
    // The way to what may be read has to be looked up.
    ...[...new Set(ways)].map((path) => `(allow file-read-metadata (literal ${quote(path)}))`),
    ...secrets.map((path) => `(deny file-read* file-write* (subpath ${quote(path)}))`),
    ...readable.map((path) => `(allow file-read* (subpath ${quote(path)}))`),
    // A copy of ours may be inside a hidden folder.
    ...(hidden.length ? roots.map((root) => `(allow process-exec* (subpath ${root}))`) : []),
    ...replaceable.flatMap(replaceableFile),
    ...roots.map((root) => `(allow file-read* file-write* (subpath ${root}))`),
    // Later rules win: a root cannot be renamed, removed or replaced.
    ...roots.map((root) => `(deny file-write-unlink (literal ${root}))`),
    ...(options.network === 'internet' ? internet(options.loopbackPort) : ['(deny network*)']),
  ].join('\n');
  return ['/usr/bin/sandbox-exec', '-p', profile, ...command];
}

/** The sandbox's own words when it, or the command in it, could not be started. */
export function notStarted(exitCode: number | null, log: string): boolean {
  return exitCode !== 0 && (process.platform === 'linux' ? /^(bwrap|setpriv|prlimit|nice|\/usr\/bin\/nice): /.test(log) : log.startsWith('sandbox-exec: '));
}
