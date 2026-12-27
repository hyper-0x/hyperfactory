// Installs exactly the Paperclip we checked: the packages in ./package/package-lock.json, with `npm ci`
// (SPEC.md, "Paperclip").
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statfsSync, unlinkSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executable, findProgram } from '../connections/detect.ts';
import { lock, lockSoon, putInPlace, startWork, toolsFolder } from '../connections/shared-tools.ts';
import { run } from '../engine/process.ts';

/** About what the installed program takes. */
const MEGABYTES = 2900;
/** The program, the downloads kept while it is installed, and room to spare. */
const NEEDED_BYTES = 6e9;
const TIMEOUT_MS = 20 * 60_000;
const ERROR_LINES = 15;
const TEMPORARY = 'paperclip.tmp-';
/** Where Paperclip and npm find the system's programs; the user's own PATH is not their business. */
export const SYSTEM_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];

export interface InstallerOptions {
  dataDir: string;
  /** Where installed programs go; without it `<dataDir>/tools`. */
  tools?: string;
  /** Called when an install starts or ends, and when the program is removed. */
  changed(): void;
  /** For tests: another npm, package list, registry, disk or time limit. */
  npm?: string;
  packageDir?: string;
  registry?: string;
  freeBytes?: (folder: string) => number;
  timeoutMs?: number;
  npmArgs?: string[];
  deleteFolder?: (path: string) => Promise<void>;
}

export function createInstaller(options: InstallerOptions) {
  const tools = toolsFolder(options.dataDir, options.tools);
  const folder = join(tools, 'paperclip');
  const program = join(folder, 'node_modules', '.bin', 'paperclipai');
  const packageDir = options.packageDir ?? fileURLToPath(new URL('./package/', import.meta.url));
  const version: string = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')).dependencies.paperclipai;
  const freeBytes = options.freeBytes ?? ((path: string) => {
    const { bavail, bsize } = statfsSync(path);
    return bavail * bsize;
  });
  /** The one install: how to end it, and the program it is running. */
  let job: { abort: AbortController; step: Promise<unknown> } | undefined;
  let error: string | null = null;
  /** Removed programs that are still being deleted. */
  let deleting = 0;
  const deleteFolder = options.deleteFolder ?? ((path: string) => rm(path, { recursive: true, force: true, maxRetries: 3 }));

  /** After the answer: deleting takes a while. Cut short, the next install finishes it. */
  async function throwAway(away: string): Promise<void> {
    deleting++;
    // While this is held, an install does not stop to delete it itself.
    let held: (() => void) | null = null;
    try {
      held = lock(join(tools, 'paperclip.installing'), 'shared');
      await deleteFolder(away);
    } catch (failure) {
      console.error('factory paperclip: the removed program is not all deleted yet:', failure);
    } finally {
      held?.();
      deleting--;
    }
  }

  /** Why there is not room enough, or null. */
  function tooLittle(): string | null {
    const free = freeBytes(tools);
    if (free >= NEEDED_BYTES) return null;
    const waiting = deleting ? ' The removed Paperclip is still being deleted: try again in a minute.' : '';
    return `Installing Paperclip needs ${NEEDED_BYTES / 1e9} GB of free disk space. Free now: ${(free / 1e9).toFixed(1)} GB.${waiting}`;
  }

  /** Null when it worked or was cancelled, otherwise why not. */
  async function work(current: NonNullable<typeof job>, npm: string): Promise<string | null> {
    const limit = options.timeoutMs ?? TIMEOUT_MS;
    const timeout = AbortSignal.timeout(limit);
    const signal = AbortSignal.any([current.abort.signal, timeout]);
    let temporary: string | undefined;
    let placed = false;
    let done: (() => void) | undefined;
    try {
      // Leftovers first: deleting them, or waiting for a service that does, takes a while.
      done = await startWork(tools, 'paperclip', signal);
      const short = tooLittle();
      if (short) return short;
      temporary = await mkdtemp(join(tools, TEMPORARY));
      // Only `app` is kept. npm's downloads and home are beside it, and go.
      const app = join(temporary, 'app');
      const home = join(temporary, 'home');
      await mkdir(app);
      await mkdir(home);
      for (const file of ['package.json', 'package-lock.json']) await copyFile(join(packageDir, file), join(app, file));
      // Its whole environment: none of the user's npm settings, keys or tokens.
      const env = {
        PATH: [dirname(process.execPath), ...SYSTEM_PATH].join(delimiter),
        LANG: process.env.LANG ?? 'en_US.UTF-8',
        HOME: home,
        PAPERCLIP_HOME: home,
        DO_NOT_TRACK: '1',
        PAPERCLIP_TELEMETRY_DISABLED: '1',
      };
      const command = [
        npm, 'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier',
        `--registry=${options.registry ?? 'https://registry.npmjs.org/'}`,
        // Named, so that the user's and the computer's settings files are not read. They must differ.
        `--userconfig=${join(home, 'npmrc-user')}`, `--globalconfig=${join(home, 'npmrc-global')}`,
        `--cache=${join(temporary, 'cache')}`, ...(options.npmArgs ?? []),
      ];
      const step = run(command, { cwd: app, replaceEnv: env, signal });
      current.step = step;
      const installed = await step;
      let log = installed.log;
      let why = 'npm could not install Paperclip.';
      if (installed.exitCode === 0 && !signal.aborted) {
        await linkDatabaseLibraries(app);
        const check = run([join(app, 'node_modules', '.bin', 'paperclipai'), '--version'], { cwd: app, replaceEnv: env, keepStdout: true, signal });
        current.step = check;
        const answer = await check;
        if (!signal.aborted && answer.exitCode === 0 && answer.stdout.trim() === version) {
          await putInPlace(app, folder, () => existsSync(program), signal);
          placed = true;
          return null;
        }
        log = answer.log;
        why = 'Paperclip was installed but does not start.';
      }
      if (current.abort.signal.aborted) return null;
      if (timeout.aborted) return `Installing took more than ${Math.round(limit / 60_000)} minutes.`;
      return [...log.trim().split('\n').slice(-ERROR_LINES), why].join('\n').trim();
    } catch (failure) {
      if (current.abort.signal.aborted) return null;
      return failure instanceof Error ? failure.message : String(failure);
    } finally {
      // npm's downloads take a while to delete; if the service stops first, the next install finishes it.
      if (temporary) {
        const swept = rm(temporary, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
        if (!placed) await swept; // after a success nothing waits for it
      }
      done?.();
    }
  }

  return {
    /** The version we install. */
    version,

    /** Null when the installed program is there. */
    info() {
      if (existsSync(program)) return null;
      return { version, folder, megabytes: MEGABYTES, running: job !== undefined, error };
    },

    /** Returns why not, or null once it has started. It answers at once: nothing is waited for here. */
    async start(): Promise<string | null> {
      if (job) return 'Paperclip is already being installed';
      if (existsSync(program)) return 'Paperclip is already installed';
      // The npm beside our own Node: in the app, the one we ship.
      const beside = join(dirname(process.execPath), 'npm');
      const npm = options.npm ?? (executable(beside) ? beside : findProgram('npm', { dataDir: tools, home: homedir(), path: process.env.PATH ?? '' }));
      if (!npm) return 'npm was not found';
      try {
        mkdirSync(tools, { recursive: true });
        // Leftovers that nobody is deleting yet may be what takes the room: then it is looked at again after them.
        const short = tooLittle();
        if (short && (deleting || !readdirSync(tools).some((name) => name.startsWith(TEMPORARY)))) return short;
      } catch (failure) {
        return `Paperclip cannot be installed into ${tools}: ${failure instanceof Error ? failure.message : failure}`;
      }
      const current = { abort: new AbortController(), step: Promise.resolve() as Promise<unknown> };
      job = current;
      error = null;
      options.changed();
      void work(current, npm).then((why) => {
        job = undefined;
        error = why;
        options.changed();
      });
      return null;
    },

    /** False when none is running. */
    cancel(): boolean {
      job?.abort.abort();
      return job !== undefined;
    },

    /**
     * Takes the program folder away and nothing else; its files are deleted after the answer.
     * Returns why not, or null when it is gone.
     */
    async remove(): Promise<string | null> {
      if (job) return 'Paperclip is being installed';
      if (!existsSync(program)) return 'Paperclip is not installed';
      // Every service that runs Paperclip from this folder holds this lock shared.
      const alone = await lockSoon(`${folder}.lock`, 'alone', 1000);
      if (!alone) return 'Paperclip is running for another project: switch it off there first';
      let away: string | undefined;
      try {
        if (!existsSync(program)) return 'Paperclip is not installed';
        // A link goes, never what it points to.
        if (lstatSync(folder).isSymbolicLink()) unlinkSync(folder);
        else {
          // Out of its place in one step, to a name that the clean-up of leftovers knows.
          away = join(tools, `${TEMPORARY}removed-${randomBytes(6).toString('hex')}`);
          renameSync(folder, away);
        }
      } finally {
        alone();
      }
      error = null;
      if (away) void throwAway(away);
      options.changed();
      return null;
    },

    /** Ends npm; used when the service stops. */
    async stop(): Promise<void> {
      job?.abort.abort();
      await job?.step;
    },
  };
}

/**
 * The one install script that is needed, done here instead: embedded Postgres ships its libraries under
 * their full names, with a list of the short names they are loaded by.
 */
async function linkDatabaseLibraries(app: string): Promise<void> {
  const packages = join(app, 'node_modules', '@embedded-postgres');
  if (!existsSync(packages)) return;
  for (const name of readdirSync(packages)) {
    const root = join(packages, name);
    const list = join(root, 'native', 'pg-symlinks.json');
    if (!existsSync(list)) continue;
    for (const { source, target } of JSON.parse(readFileSync(list, 'utf8')) as { source: string; target: string }[]) {
      const [from, to] = [resolve(root, source), resolve(root, target)];
      // The list is the package's own words: nothing outside the package.
      if (!from.startsWith(root + sep) || !to.startsWith(root + sep)) throw new Error(`${name}: a library link points outside its package`);
      await symlink(relative(dirname(to), from), to).catch((failure: NodeJS.ErrnoException) => {
        if (failure.code !== 'EEXIST') throw failure;
      });
    }
  }
}
