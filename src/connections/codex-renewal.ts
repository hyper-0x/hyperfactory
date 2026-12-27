/**
 * Linux, codex with its own sign-in (SPEC.md, "Linux, what differs"). Codex renews by renaming a new auth.json
 * over the old one, which a file shown alone in the sandbox does not allow, and it drops the new token when saving
 * fails: the user would be signed out for good. So it is renewed here, outside, by the user's own codex, before each
 * stage; inside, the file is only read.
 */
import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Billing } from '../contract.ts';

const TIMEOUT_MS = 60_000;

// app-server reads the user's settings. These keep it from starting or sending more than the renewal needs; what
// else it would fetch (the
// account's settings, the list of models) is pointed at a port that refuses.
const SWITCHES = [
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
const NOT_PLAIN = 'The sign-in file of Codex (auth.json) does not lead to a plain file of yours, so Codex was not run.';
const UNCHANGED = 'Codex could not renew its sign-in, so it was not run. Sign in again under Connections.';
const API_KEY = 'Codex is signed in with an API key of its own, which cannot be renewed and so is not used on Linux. Save the key under Connections and choose API key.';

/** Which file the path leads to and when it was written; never what is in it. A sentence when it will not do. */
function seen(path: string): { inode: bigint; written: bigint } | string {
  let file: string;
  try {
    file = realpathSync.native(path);
  } catch {
    return MISSING;
  }
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return MISSING;
  if (!stat.isFile() || stat.uid !== BigInt(process.getuid!())) return NOT_PLAIN;
  return { inode: stat.ino, written: stat.mtimeNs };
}

/**
 * One renewal at a time among all services of this user (there is one for each project): two would use the same
 * refresh token. The lock is one on a database file, which the system lets go of when its holder ends.
 */
async function inTurn<T>(home: string, signal: AbortSignal, act: () => Promise<T>): Promise<T> {
  const folder = join(home, '.cache/hyperfactory');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(folder, 'codex-renewal.db'));
  try {
    for (;;) {
      signal.throwIfAborted();
      try {
        lock.exec('BEGIN EXCLUSIVE');
        break;
      } catch (error) {
        if (!/locked|busy/i.test(String(error))) throw error;
        await sleep(100);
      }
    }
    return await act();
  } finally {
    lock.close();
  }
}

/**
 * Asks `codex app-server` to renew. Its answer may name the account, so nothing of it is kept, and whether it
 * worked is told by the file alone. Not ended when the stage is cancelled: a renewal cut off may lose the token.
 */
function ask(program: string, env: Record<string, string>, cwd: string, within: number): Promise<void> {
  return new Promise((done) => {
    // A group of its own: a Ctrl-C meant for the service does not reach it half way.
    const child = spawn(program, ['app-server', ...SWITCHES.flatMap((setting) => ['-c', setting])], {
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
    const timer = setTimeout(kill, within);
    const end = () => {
      clearTimeout(timer);
      kill();
      child.stdout.destroy();
      done();
    };
    child.once('error', end).once('exit', end);
    child.stdin.on('error', () => {});
    createInterface(child.stdout).on('line', (line) => {
      // The answer to the second request: it has done what it can, and ends when its input does.
      if (/"id":\s*2[,}]/.test(line)) child.stdin.end();
    });
    for (const message of [
      { id: 1, method: 'initialize', params: { clientInfo: { name: 'hyperfactory', version: '1' } } },
      { method: 'initialized' },
      { id: 2, method: 'account/read', params: { refreshToken: true } },
    ]) child.stdin.write(`${JSON.stringify(message)}\n`);
  });
}

export interface Renewal {
  /** The user's codex, as found. */
  program: string;
  /** What it is started with: the short environment of a tool, with the user's CODEX_HOME. */
  env: Record<string, string>;
  home: string;
  /** A folder of the stage's own, not the copy. */
  cwd: string;
  /** What `codex login status` told. */
  billing: Billing;
  signal: AbortSignal;
  within?: number;
}

/** Renews the sign-in. Gives why the stage cannot start, or null. */
export async function renewCodex({ program, env, home, cwd, billing, signal, within = TIMEOUT_MS }: Renewal): Promise<string | null> {
  if (billing === 'key') return API_KEY;
  const signIn = join(env.CODEX_HOME || join(home, '.codex'), 'auth.json');
  return inTurn(home, signal, async () => {
    const before = seen(signIn);
    if (typeof before === 'string') return before;
    await ask(program, env, cwd, within);
    const after = seen(signIn);
    if (typeof after === 'string') return after;
    return before.inode === after.inode && before.written === after.written ? UNCHANGED : null;
  });
}
