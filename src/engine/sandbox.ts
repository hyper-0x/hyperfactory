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
import { lstatSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROXY_PORT } from './relay.ts';
import { isFolder, linuxSandbox, linuxSees, neededByChecks, within } from './sandbox-linux.ts';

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
// Where sign-ins and keys are in a home folder. A name that ends in "/" is a folder. Any other is a file, and on
// macOS what begins like it is closed too: the copies editors and people leave beside it.
const SECRETS = [
  '.ssh/', '.gnupg/', '.aws/', '.azure/', '.kube/', '.docker/', '.netrc', '.git-credentials', '.npmrc',
  '.config/gh/', '.config/gcloud/', '.config/git/credentials',
  '.claude/', '.claude.json', '.codex/', '.pi/', '.local/share/opencode/', 'Library/Keychains/',
];
// More of them, for macOS, where a check reads the home folder. A check's home folder is empty on Linux.
if (process.platform === 'darwin') SECRETS.push(
  // Keys, tokens and sign-ins of the system and of the large services.
  '_netrc', '.boto', '.s3cfg', '.oci/',
  // The AI tools.
  '.gemini/', '.copilot/', '.config/github-copilot/', 'Library/Application Support/Claude/', 'Library/Application Support/Codex/',
  // Package tools: the files that hold what signs in to a registry, not the folders, which builds need.
  '.yarnrc.yml', '.config/pnpm/rc', '.config/pnpm/auth.ini', 'Library/Preferences/pnpm/rc', 'Library/Preferences/pnpm/auth.ini', '.bunfig.toml', '.cargo/credentials.toml', '.cargo/credentials', '.gem/credentials', '.local/share/gem/credentials', '.bundle/config', '.pypirc', '.pip/pip.conf', '.config/pip/pip.conf', 'Library/Application Support/pip/pip.conf', '.composer/auth.json', '.config/composer/auth.json', '.m2/settings.xml', '.m2/settings-security.xml', '.gradle/gradle.properties', '.nuget/NuGet/NuGet.Config', '.hex/hex.config', '.pub-cache/credentials.json', '.ivy2/.credentials', 'Library/Application Support/dart/pub-credentials.json', '.local/share/uv/credentials/', '.config/pypoetry/auth.toml', 'Library/Application Support/pypoetry/auth.toml',
  // Browsers: their cookies and saved passwords.
  'Library/Application Support/Google/Chrome/', 'Library/Application Support/Chromium/', 'Library/Application Support/BraveSoftware/', 'Library/Application Support/Microsoft Edge/', 'Library/Application Support/Firefox/', 'Library/Application Support/Arc/', 'Library/Application Support/Vivaldi/', 'Library/Application Support/com.operasoftware.Opera/', 'Library/Cookies/', 'Library/Safari/', 'Library/Containers/com.apple.Safari/',
  // Shells: what was typed, and the profiles, where people export keys. zsh, bash and sh go on without them.
  '.zsh_history', '.zsh_sessions/', '.bash_history', '.local/share/fish/', '.zshenv', '.zprofile', '.zshrc', '.zlogin', '.zlogout', '.profile', '.bash_profile', '.bash_login', '.bashrc', '.bash_logout', '.config/fish/',
  // Other command line tools.
  '.terraform.d/credentials.tfrc.json', '.terraformrc', '.pulumi/credentials.json', '.vault-token', '.config/containers/auth.json', '.config/hub', '.config/glab-cli/', 'Library/Application Support/glab-cli/', '.config/doctl/', 'Library/Application Support/doctl/', '.config/hcloud/', '.databrickscfg', '.snowflake/', '.fly/config.yml', 'Library/Application Support/com.vercel.cli/', 'Library/Preferences/netlify/', '.config/netlify/', '.wrangler/config/', '.config/.wrangler/', 'Library/Preferences/.wrangler/', '.config/configstore/firebase-tools.json', '.railway/config.json', '.ngrok2/', '.config/ngrok/', 'Library/Application Support/ngrok/', '.cache/huggingface/token', '.huggingface/token', '.config/stripe/', '.sentryclirc', '.config/rclone/', '.config/op/', '.config/sops/', '.config/age/', '.password-store/', '.pgpass', '.my.cnf', '.mylogin.cnf',
);

/** The same folders where a variable has moved them. */
function movedSecrets(): [string, string][] {
  const { CARGO_HOME, CLAUDE_CONFIG_DIR, CODEX_HOME, XDG_CONFIG_HOME, XDG_DATA_HOME } = process.env;
  const found: [string, string][] = [];
  const add = (base: string | undefined, ...names: string[]) => {
    if (base) for (const name of names) found.push([resolve(base), name]);
  };
  add(CLAUDE_CONFIG_DIR, '');
  add(CODEX_HOME, '');
  add(CARGO_HOME, 'credentials.toml', 'credentials');
  // Its settings can hold a token too. Not those of the usual place: a check on macOS runs cargo with them.
  if (CARGO_HOME && resolve(CARGO_HOME) !== join(homedir(), '.cargo')) add(CARGO_HOME, 'config.toml', 'config');
  // What the list has below the usual place of each.
  const below = (folder: string) => SECRETS.filter((name) => name.startsWith(folder)).map((name) => name.slice(folder.length));
  add(XDG_CONFIG_HOME, ...below('.config/'));
  add(XDG_DATA_HOME, ...below('.local/share/'));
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

// A link in the list closes the folder it leads to only where that takes nothing else from a check: not one
// that holds the home folder, a temporary folder or a writable one, and none that holds or is part of the system.
const SYSTEM = ['/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/opt', '/dev', '/private/etc', '/private/var/db'];
function spared(folder: string, writable: string[]): boolean {
  return [homedir(), tmpdir(), '/tmp', ...writable, ...SYSTEM].some((path) => within(real(path), folder)) || SYSTEM.some((path) => within(folder, path));
}

/**
 * The Seatbelt rules that close one name of the list. Seatbelt matches real paths, so the name has the links on
 * the way resolved. Where the name is itself a link, what it leads to is closed too, but only as that one file
 * or folder.
 */
function closedByName([base, name]: [string, string], writable: string[]): string[] {
  const path = name.replace(/\/$/, '');
  const here = join(real(join(base, dirname(path))), basename(path));
  const target = real(join(base, path));
  const deny = (filter: string, at: string) => `(deny file-read* file-write* (${filter} ${quote(at)}))`;
  // A moved folder is named '' here.
  if (name === '' || name.endsWith('/')) return [...new Set([here, target])].filter((folder) => !spared(folder, writable)).map((folder) => deny('subpath', folder));
  // `.netrc` also closes `.netrc.bak`, `.netrc~` and vim's `.netrc.swp`; then vim's `.name.swp` and Emacs's `#name#`.
  const [folder, file] = [dirname(here), basename(here)];
  const starts = [here, `${folder}/#${file}`, ...(file.startsWith('.') ? [] : [`${folder}/.${file}`])];
  const led = target !== here && !within(target, '/dev') && !lstatSync(target, { throwIfNoEntry: false })?.isDirectory();
  return [deny('subpath', here), ...starts.map((start) => deny('prefix', start)), ...(led ? [deny('literal', target)] : [])];
}

/** An SBPL string: only backslash and double quote are special. */
function quote(path: string): string {
  return `"${path.replace(/[\\"]/g, '\\$&')}"`;
}

/** The folders above `path`: the way to it has to be looked up even where nothing else may be read. */
function above(path: string): string[] {
  const parent = dirname(path);
  return parent === path ? [] : [parent, ...above(parent)];
}

/** Where sign-ins and keys are: the names of the list, and as Linux takes them. */
function secretPlaces(): { all: [string, string][]; paths: string[]; moved: string[] } {
  const moved = movedSecrets();
  const all = [...SECRETS.map((name): [string, string] => [homedir(), name]), ...moved];
  // Both spellings: a secret folder may itself be a link to somewhere else. Linux leaves out a link to a folder
  // whose hiding would take what checks need; a linked file is hidden wherever it lies.
  const spelled = (base: string, name: string) => {
    const [here, target] = [join(real(base), name), real(join(base, name))];
    return target !== here && isFolder(target) && neededByChecks(target) ? [] : [here, target];
  };
  return { all, paths: all.flatMap(([base, name]) => spelled(base, name.replace(/\/$/, ''))), moved: moved.map(([base]) => base) };
}

export const rustupHome = () => process.env.RUSTUP_HOME || join(homedir(), '.rustup');

/** Whether a check with these `hidden` folders could start the program at `path`. macOS reads all but what is named. */
export function checkSees(path: string, hidden: string[]): boolean {
  return process.platform !== 'linux' || linuxSees(path, hidden, secretPlaces(), [join(rustupHome(), 'toolchains')]);
}

/**
 * The command to run instead of `command`. `writable` folders must exist; they can be read too, even
 * where reading is otherwise denied. Without `network` there is none. With it the command is an agent,
 * which reads nothing in the home folder or the `closed` folders but `writable`, `readable` and each `shown` file `from`.
 * Nothing in a `hidden` folder can be read or started but what `writable` and `readable` name. Each must be there.
 * An agent on Linux has its way out only when whoever runs the command serves it (`link: serveInternet`); there
 * `loopbackPort` needs no opening, and a `shown` file is read, and only read, at `at`, a file that is there in a
 * writable folder. On macOS `at` is the caller's link to it.
 */
export function sandboxed(
  command: string[],
  options: { writable: string[]; network?: 'internet'; loopbackPort?: number; readable?: string[]; shown?: { from: string; at: string }[]; closed?: string[]; hidden?: string[] },
): string[] {
  const places = secretPlaces();
  const secrets = places.paths;
  if (process.platform === 'linux') {
    if (!options.network) return linuxSandbox(command, options, places);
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
  const writable = options.writable.map((path) => realpathSync.native(path));
  const roots = writable.map(quote);
  // Both spellings: what is named may be a link.
  const readable = [...new Set([...(options.readable ?? []), ...(options.shown ?? []).map((one) => one.from)].flatMap((path) => [path, real(path)]))];
  const agent = options.network === 'internet';
  // No `real` here: a folder that cannot be named must not stay open.
  const hidden = (options.hidden ?? []).map((path) => quote(realpathSync.native(path)));
  const ways = agent || hidden.length
    ? [...options.writable.map((path) => realpathSync.native(path)), ...readable].flatMap(above)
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
    ...places.all.flatMap((one) => closedByName(one, writable)),
    ...readable.map((path) => `(allow file-read* (subpath ${quote(path)}))`),
    // A copy of ours may be inside a hidden folder.
    ...(hidden.length ? roots.map((root) => `(allow process-exec* (subpath ${root}))`) : []),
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
