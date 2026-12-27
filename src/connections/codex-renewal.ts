// Lets the user's own codex renew its sign-in before a stage, so that a stage only reads it.
/**
 * Codex with its own sign-in (SPEC.md, "Codex's sign-in"). Codex renews by renaming a new auth.json over the old
 * one, and it loses the new token when it cannot save it or is ended half way: the user is then signed out for
 * good. So inside a stage the file is only read, and before each stage the user's own codex, outside, is given
 * the chance to renew.
 *
 * A renewal token works once. So codex is not told to renew: it does so when it would at its own next start. It is
 * never cut while it may be renewing, one runs at a time, and it is not started when it could not save.
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, lstatSync, mkdirSync, realpathSync, statfsSync, statSync } from 'node:fs';
import { dirname, join, parse } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

/** The versions this was tried with (test/codex-real.test.ts): another may start or send something new. */
export const TESTED = ['0.179.0'];
export const testedVersion = (version: string | null) => TESTED.some((tested) => version === `codex-cli ${tested}`);

// After this, codex's input is closed: it finishes what it is doing and ends. Its own limit for a renewal is 45 s.
const WITHIN_MS = 120_000;
// And this much later it is killed, the very last step: a renewal cut off may lose the sign-in.
const GRACE_MS = 60_000;
// Longer than a codex that this service started can hold the lock.
const WAIT_MS = 240_000;
const ROOM = 10_000_000;

// The system's program that runs another under a lock, and gives 75 when another holds it. The lock is held by
// this program, which waits for codex: nothing codex starts and leaves can hold on to it.
const LOCK = process.platform === 'darwin'
  ? ['/usr/bin/lockf', '-k', '-s', '-t', '0']
  : ['/usr/bin/flock', '--close', '--nonblock', '--conflict-exit-code', '75'];
const BUSY = 75;

// app-server reads the user's settings. These keep it from starting or sending more than the renewal needs; what
// else it would fetch (the account's settings, the list of models) is pointed at a port that refuses.
const SWITCHES = [
  // A provider of the user's own may name a program that fetches its token.
  'model_provider="openai"',
  'features.plugins=false',
  'otel.exporter="none"',
  'otel.trace_exporter="none"',
  'otel.metrics_exporter="none"',
  'analytics.enabled=false',
  'chatgpt_base_url="http://127.0.0.1:9/backend-api/"',
  // Its list of models is fetched from here.
  'openai_base_url="http://127.0.0.1:9/v1"',
  'check_for_update_on_startup=false',
];

const MISSING = 'Codex has no sign-in file (auth.json), which the sandbox needs: it may keep its sign-in in the system keyring. Set cli_auth_credentials_store = "file" in its config.toml and sign in again under Connections.';
const NOT_PLAIN = 'The sign-in file of Codex (auth.json) does not lead to a plain file of yours, so Codex was not run. Make it one (a file left by "sudo codex" belongs to someone else: remove it), then sign in again under Connections.';
const CANNOT_SAVE = 'Codex could not save a new sign-in, so it was not started and nothing was sent. Its auth.json must be a file with one name that you can write, in a folder you can write, on a disk with free space, and its lock files auth.lock and auth.json.lock, where they are there, must be yours and writable (one left by "sudo codex" is not).';
const STOPPED = 'Codex did not finish renewing its sign-in and was stopped, so it was not run. Check the connection and try again; if Codex then asks you to sign in, sign in again under Connections.';
const NO_LOCK = `Codex's sign-in is renewed with the program ${LOCK[0]}, which could not be started, so Codex was not run. ${process.platform === 'darwin' ? 'It is part of macOS: restart the computer and try again.' : 'Install the package "util-linux" and try again.'}`;
const STUCK = (lock: string) => `Codex was not run: another codex that renews its sign-in has not ended for 4 minutes and holds ${lock}. End that "codex app-server" process, or restart the computer, then try again.`;

/** Why codex must not be started to renew, or null. Only looks at the file, never into it. */
function unfit(codexHome: string, room: number): string | null {
  let file: string;
  try {
    file = realpathSync.native(join(codexHome, 'auth.json'));
  } catch {
    return MISSING;
  }
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return MISSING;
  if (!stat.isFile() || stat.uid !== process.getuid!()) return NOT_PLAIN;
  if (stat.nlink > 1) return CANNOT_SAVE;
  try {
    // It writes the new file beside the old one, and its locks in its own folder.
    accessSync(file, constants.W_OK);
    for (const folder of [dirname(file), codexHome]) accessSync(folder, constants.W_OK | constants.X_OK);
    const disk = statfsSync(dirname(file));
    if (disk.bavail * disk.bsize < room) return CANNOT_SAVE;
    // Codex opens its two locks only after the token is spent.
    for (const lock of [join(codexHome, 'auth.lock'), join(dirname(file), `${parse(file).name}.json.lock`)]) {
      if (!lstatSync(lock, { throwIfNoEntry: false })) continue;
      const target = statSync(lock);
      if (!target.isFile() || target.uid !== process.getuid!()) return CANNOT_SAVE;
      accessSync(lock, constants.W_OK);
    }
  } catch {
    return CANNOT_SAVE;
  }
  return null;
}

/**
 * One run of `codex app-server` that renews if codex finds it due, under a lock that lasts as long as codex does,
 * also when this service is gone. Its answer may name the account, so nothing of it is kept. Not ended when the
 * stage is cancelled.
 */
function ask(lock: string, { program, env, cwd, within = WITHIN_MS, grace = GRACE_MS }: Renewal): Promise<'ended' | 'busy' | 'stopped' | 'no-lock'> {
  return new Promise((done) => {
    // A group of its own: a Ctrl-C meant for the service does not reach it half way.
    const child = spawn(LOCK[0]!, [...LOCK.slice(1), lock, program, 'app-server', ...SWITCHES.flatMap((setting) => ['-c', setting])], {
      cwd,
      env: { ...env, CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1' },
      detached: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const kill = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // It has ended.
      }
    };
    let stopped = false;
    let timer = setTimeout(() => {
      child.stdin.end();
      timer = setTimeout(() => {
        stopped = true;
        kill();
      }, grace);
    }, within);
    const end = (how: 'ended' | 'busy' | 'stopped' | 'no-lock') => {
      clearTimeout(timer);
      kill();
      child.stdout.destroy();
      done(how);
    };
    child.once('error', () => end('no-lock'));
    child.once('exit', (code) => end(stopped ? 'stopped' : code === BUSY ? 'busy' : 'ended'));
    child.stdin.on('error', () => {});
    createInterface(child.stdout).on('line', (line) => {
      // The answer to the second request: it has done what it can, and ends when its input does.
      if (/"id":\s*2[,}]/.test(line)) child.stdin.end();
    });
    for (const message of [
      { id: 1, method: 'initialize', params: { clientInfo: { name: 'hyperfactory', version: '1' } } },
      { method: 'initialized' },
      // Not `refreshToken: true`: that renews every time.
      { id: 2, method: 'account/read', params: { refreshToken: false } },
    ]) child.stdin.write(`${JSON.stringify(message)}\n`);
  });
}

export interface Renewal {
  /** The codex to run, of a tested version. */
  program: string;
  /** What it is started with: the short environment of a tool, with the user's CODEX_HOME. */
  env: Record<string, string>;
  home: string;
  /** A folder of the stage's own, not the copy. */
  cwd: string;
  signal: AbortSignal;
  within?: number;
  grace?: number;
  /** How long to wait for another's renewal. */
  wait?: number;
  /** Bytes that must be free where the sign-in is. */
  room?: number;
}

/**
 * Lets codex renew its sign-in if it is about to run out. Gives why the stage cannot start, or null. Null does not
 * say that the sign-in is good: codex does not tell, so the stage does.
 */
export async function renewCodex(renewal: Renewal): Promise<string | null> {
  const { env, home, signal, room = ROOM, wait = WAIT_MS } = renewal;
  const codexHome = env.CODEX_HOME || join(home, '.codex');
  const folder = join(home, '.cache/hyperfactory');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  // One at a time for all services of this user (there is one for each project).
  const lock = join(folder, 'codex-renewal.lock');
  const since = performance.now();
  for (;;) {
    signal.throwIfAborted();
    const why = unfit(codexHome, room);
    if (why) return why;
    const how = await ask(lock, renewal);
    if (how === 'stopped') return STOPPED;
    if (how === 'no-lock') return NO_LOCK;
    // The stage is shown the file: it has to be there still.
    if (how === 'ended') return unfit(codexHome, 0);
    if (performance.now() - since >= wait) return STUCK(lock);
    await sleep(200);
  }
}
