import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeEnvNames } from './connections/claude-env.ts';
import { createConnections } from './connections/connections.ts';
import { DESKTOP } from './connections/signin.ts';
import { parseConfig } from './core/guards.ts';
import { createEngine } from './engine/engine.ts';
import { git, revParse } from './engine/git.ts';
import { closeInherited } from './engine/inherited.ts';
import { onWsl } from './engine/sandbox-linux.ts';
import { selfTest } from './engine/self-test.ts';
import { createPaperclip } from './paperclip/paperclip.ts';
import { createServer } from './server/server.ts';
import { openStore } from './store/store.ts';

// Before any other program is started.
closeInherited();

// Checks can read this process's environment, and the sandbox cannot stop that (SPEC.md, "No secret
// in a process a check can look at"). So start again, in place, with only these.
const KEEP = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR',
  'CARGO_HOME', 'RUSTUP_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'PORT',
  // Linux: the way to the key store and to a terminal window. Checks and agents are not handed them; programs the
  // service runs for itself (secret-tool, the terminal, its git) have them.
  ...(process.platform === 'linux' ? DESKTOP : []),
];
const claudeNames = claudeEnvNames(process.env);
if (claudeNames.length > 0) process.env.FACTORY_CLAUDE_ENV = claudeNames.join(',');
else delete process.env.FACTORY_CLAUDE_ENV;
const extra = Object.keys(process.env).filter((name) => !KEEP.includes(name) && !name.startsWith('FACTORY_') && name !== '__CF_USER_TEXT_ENCODING');
if (extra.length > 0 && process.execve) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !extra.includes(name)));
  process.execve(process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1)], clean);
}

function fail(message: string): never {
  console.error(`factory: ${message}`);
  process.exit(1);
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

// Checks run only inside a sandbox, and there is one for these.
if (!['darwin', 'linux'].includes(process.platform)) fail(`this factory runs on macOS and Linux only, not ${process.platform}`);

// In our system in WSL root can reach the Windows drives, so nothing that runs project code is root there.
if (onWsl() && process.getuid!() === 0) fail('Hyperfactory on Windows does not run as root');

const configFile = process.env.FACTORY_CONFIG;
if (!configFile) fail('set FACTORY_CONFIG to the path of a JSON config file');

let raw: unknown;
try {
  raw = JSON.parse(readFileSync(configFile, 'utf8'));
} catch (error) {
  fail(`cannot read config ${configFile}: ${message(error)}`);
}
const parsed = parseConfig(raw);
if (!parsed.ok) fail(`bad config ${configFile}: ${parsed.error}`);
const config = parsed.config;

const port = Number(process.env.PORT || 4300);
if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`bad PORT: ${process.env.PORT}`);

// A socket file in place of the port: then nothing listens on TCP, which in WSL Windows programs could reach.
const socket = process.env.FACTORY_SOCKET;
if (socket) {
  if (process.platform !== 'linux') fail('FACTORY_SOCKET works on Linux only');
  // Checks see an empty home folder, so there they cannot even find it.
  if (!isAbsolute(socket) || !resolve(socket).startsWith(homedir() + sep)) fail(`FACTORY_SOCKET must be a path in the home folder: ${socket}`);
  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  const folder = lstatSync(dirname(socket));
  if (!folder.isDirectory() || folder.uid !== process.getuid?.() || (folder.mode & 0o77) !== 0) {
    fail(`the folder of FACTORY_SOCKET must be a folder of this user that nobody else can open (0700): ${dirname(socket)}`);
  }
  const there = lstatSync(socket, { throwIfNoEntry: false });
  if (there) {
    if (!there.isSocket()) fail(`FACTORY_SOCKET names something that is not a socket: ${socket}`);
    const answers = await new Promise<boolean>((done) => {
      const other = connect(socket).on('connect', () => { other.destroy(); done(true); }).on('error', () => done(false));
    });
    if (answers) fail(`another factory is listening on ${socket}`);
    unlinkSync(socket); // left by a service that was killed
  }
}

// Without a readable base branch every run would sit in QUEUED.
if (!statSync(config.repoPath, { throwIfNoEntry: false })?.isDirectory()) {
  fail(`repoPath is not a folder: ${config.repoPath}`);
}
const where = await git(
  config.repoPath, 'rev-parse', '--is-inside-work-tree', '--is-bare-repository', '--absolute-git-dir', '--show-prefix',
).catch((error) => fail(`repoPath is not a git repository: ${config.repoPath} (${message(error)})`));
// git names files from the top folder, so protected paths would silently miss from below it.
const [inWorkTree, bare, gitDir = '', prefix] = where.split('\n');
const atTop =
  inWorkTree === 'true' ? prefix === ''
  : bare === 'true' && realpathSync.native(gitDir) === realpathSync.native(config.repoPath);
if (!atTop) fail(`repoPath must be the top folder of its repository: ${config.repoPath}`);
await revParse(config.repoPath, `refs/heads/${config.baseBranch}`).catch(() =>
  fail(`baseBranch "${config.baseBranch}" is not a branch with a commit in ${config.repoPath}`),
);

try {
  const dataDir = resolve(process.env.FACTORY_DATA || '.data');
  mkdirSync(dataDir, { recursive: true });
  const store = openStore(join(dataDir, 'factory.db'));
  if (process.platform === 'linux') await selfTest(dataDir);
  // Installed programs, which several projects may share.
  const tools = process.env.FACTORY_TOOLS;
  const connections = createConnections({ dataDir, tools });
  // Runs on Windows are not offered yet: only a build of the Windows program made for tests asks for them.
  const closed = onWsl() && process.env.FACTORY_TEST_RUNS !== '1' ? 'runs are not available on Windows yet' : null;
  const engine = createEngine({ store, config, worker: connections.worker(), dataDir, closed });
  const paperclip = createPaperclip({ dataDir, tools, engine, store });
  const webDir = fileURLToPath(new URL('../web/dist', import.meta.url));
  // Kept in memory only: whoever started the service reads it from the line printed below.
  const token = randomBytes(32).toString('hex');
  const server = createServer({ engine, store, config, connections, paperclip, webDir, token });

  // Listen before starting the engine: a taken port usually means another factory owns these runs.
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    if (!socket) return void server.listen(port, '127.0.0.1', done);
    const mask = process.umask(0o177);
    server.listen(socket, () => { chmodSync(socket, 0o600); done(); });
    process.umask(mask);
  });

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    server.close();
    server.closeAllConnections();
    try {
      // Together: the app waits only a few seconds for us.
      await Promise.all([engine.stop(), paperclip.stop()]);
      store.close();
      process.exit(0);
    } catch (error) {
      fail(`error while stopping: ${message(error)}`);
    }
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  // The app that started us holds our stdin open, so we never outlive it.
  if (process.env.FACTORY_PARENT === '1') process.stdin.on('error', stop).on('close', stop).resume();

  await engine.start();
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : port}`;
  process.stdout.write(`${JSON.stringify({ factory: 1, ...(socket ? { socket } : { url }), token })}\n`);
  // Paperclip calls us on a port; on a socket there is none.
  if (!stopping && !socket) paperclip.boot(url);
} catch (error) {
  fail(message(error));
}
