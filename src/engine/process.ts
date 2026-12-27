// Runs a program without a shell, in its own process group, with limits on output and a way to stop it.
import { spawn } from 'node:child_process';
import type { ChildProcess, ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { descendants, end, running } from './descendants.ts';
import type { Process } from './descendants.ts';

export const LOG_LIMIT = 8000;
/** Far below what one string can hold, so that no output can end this process. */
const STDOUT_LIMIT = 50_000_000;
const KILL_AFTER_MS = 2000;
/** The descriptor on which a Linux sandbox says that it is made and its command is about to start. */
export const SIGN_FD = 6;

export interface ProcessResult {
  /** null: it could not be started, or was killed. */
  exitCode: number | null;
  /** All of stdout, or its first `maxStdout` characters; empty unless `keepStdout`. */
  stdout: string;
  /** Last LOG_LIMIT characters of stdout and stderr. */
  log: string;
  /** Stdout went over `maxStdout` and the group was killed. */
  overflow: boolean;
  /** With `sign`: something was written to SIGN_FD. */
  started?: boolean;
}

export interface ProcessOptions {
  cwd: string;
  signal?: AbortSignal;
  input?: string;
  /** Added to the factory's environment; undefined removes a variable. */
  env?: Record<string, string | undefined>;
  /** The whole environment: nothing is inherited and `env` is ignored. */
  replaceEnv?: Record<string, string>;
  keepStdout?: boolean;
  /** Told what the child writes to its standard output, as it comes. */
  onStdout?: (text: string) => void;
  /** With `keepStdout`: the most characters to keep (50 million unless said); more kills the group. */
  maxStdout?: number;
  /** Gets a socket whose other end is the child's descriptor 5 (internet.ts, relay.ts). It is closed when the child ends. */
  link?: (socket: Duplex) => void;
  /** Listens on SIGN_FD. */
  sign?: boolean;
}

// Live process groups, mirrored to a helper that kills them if this process dies, even by SIGKILL.
const groups = new Set<number>();
let watchdog: ChildProcess | undefined;

function tellWatchdog(line: string): void {
  watchdog?.stdin?.write(line);
}

function watch(pid: number): void {
  groups.add(pid);
  if (watchdog) return tellWatchdog(`+${pid}\n`);
  // Detached: it must survive the factory's own process group being killed.
  const helper = spawn(process.execPath, [fileURLToPath(new URL('./watchdog.ts', import.meta.url))], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    env: {},
  });
  // Neither the helper nor its pipe may keep the factory alive.
  helper.unref();
  (helper.stdin as Socket | null)?.unref();
  helper.stdin?.on('error', () => {});
  const gone = () => {
    if (watchdog === helper) watchdog = undefined; // the next start gets a new one
  };
  helper.on('error', gone);
  helper.on('exit', gone);
  watchdog = helper;
  for (const group of groups) tellWatchdog(`+${group}\n`);
}

function unwatch(pid: number): void {
  groups.delete(pid);
  tellWatchdog(`-${pid}\n`);
}

/** Runs a program without a shell, in its own process group. Never rejects. */
export function run(command: string[], options: ProcessOptions): Promise<ProcessResult> {
  const { cwd, signal, input, keepStdout, maxStdout = STDOUT_LIMIT } = options;
  return new Promise((resolve) => {
    let stdout = '';
    let log = '';
    let overflow = false;
    const add = (text: string) => (log = (log + text).slice(-LOG_LIMIT));
    const fail = (error: unknown) => resolve({ exitCode: null, stdout, log: add(String(error)), overflow });
    if (signal?.aborted) return fail('aborted before start');

    // Inherited GIT_DIR and friends would point a child at another repository.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    let child;
    try {
      const [program = '', ...args] = command;
      // 'pipe' is a pair of stream sockets. 3 and 4 are the Linux sandbox's own.
      const stdio: ('pipe' | 'ignore')[] = ['pipe', 'pipe', 'pipe'];
      if (options.link || options.sign) stdio.push('ignore', 'ignore', options.link ? 'pipe' : 'ignore');
      if (options.sign) stdio.push('pipe');
      child = spawn(program, args, { cwd, detached: true, env: options.replaceEnv ?? { ...env, ...options.env }, stdio }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      return fail(error);
    }
    const { pid } = child;
    if (pid !== undefined) watch(pid);
    const link = options.link && ((child.stdio as unknown[])[5] as Duplex | undefined);
    if (link) options.link!(link);
    let started = false;
    const sign = options.sign ? ((child.stdio as unknown[])[SIGN_FD] as Duplex | undefined) : undefined;
    sign?.on('data', () => (started = true)).on('error', () => {});
    // Linux: a sandbox is a group of its own. Looked up while the way to it, through its parent, is still there.
    const inside: Process[] = [];
    const kill = (name: NodeJS.Signals | 0): boolean => {
      if (pid === undefined) return false;
      if (name !== 0) inside.push(...descendants(pid));
      if (name === 'SIGKILL') inside.forEach(end);
      try {
        return process.kill(-pid, name);
      } catch {
        return false; // group already gone
      }
    };

    let killTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    let killed: Promise<void> | undefined;
    let spawnFailed = false;
    const abort = () => {
      kill('SIGTERM');
      killed = new Promise((done) => {
        killTimer = setTimeout(() => {
          kill('SIGKILL');
          done();
        }, KILL_AFTER_MS);
      });
    };
    signal?.addEventListener('abort', abort, { once: true });

    child.stdout.setEncoding('utf8').on('data', (text: string) => {
      add(text);
      options.onStdout?.(text);
      if (!keepStdout || overflow) return;
      stdout += text;
      if (stdout.length > maxStdout) {
        overflow = true;
        stdout = stdout.slice(0, maxStdout);
        kill('SIGKILL');
      }
    });
    child.stderr.setEncoding('utf8').on('data', add);
    child.stdin.on('error', () => {}); // the child may exit without reading
    child.stdin.end(input);
    child.on('error', (error) => {
      spawnFailed = true;
      add(String(error));
    });
    child.on('exit', () => {
      link?.destroy();
      // Background processes left behind must not live on or hold the pipes open.
      if (!signal?.aborted) kill('SIGKILL');
      drainTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        sign?.destroy();
      }, KILL_AFTER_MS + 1000);
    });
    child.on('close', async (code) => {
      signal?.removeEventListener('abort', abort);
      clearTimeout(drainTimer);
      // Others in the group may still be running after the leader exits.
      if (killed && kill(0)) await killed;
      // Longer than until the SIGKILL, but not for ever: a process may be stuck in the kernel.
      for (const limit = performance.now() + 2 * KILL_AFTER_MS; inside.some(running) && performance.now() < limit;) await sleep(10);
      clearTimeout(killTimer);
      if (pid !== undefined) unwatch(pid);
      if (overflow) add(`\nstopped: more than ${maxStdout} characters of output`);
      resolve({ exitCode: spawnFailed || killed || overflow ? null : code, stdout, log, overflow, ...(options.sign ? { started } : {}) });
    });
  });
}
