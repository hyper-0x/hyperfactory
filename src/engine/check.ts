/** The one way a check is run, by the engine and by the self-test. */
import { copyFileSync, existsSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { inside } from './prepare.ts';
import { notStarted, rustupHome, sandboxed } from './sandbox.ts';
import { newMarker, runStage } from './sweep.ts';

/** All that a check sees of the factory's environment, so no key reaches it. */
const CHECK_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM'];

const OFFLINE_HINT = '\nHyperfactory: cargo runs offline in a check and has only the packages fetched before. Run "cargo fetch" in the project, then retry. A package that only this run\'s change adds has not been fetched by that: add it to the project yourself, run "cargo fetch", and start a new run.\n';

/**
 * Linux, where a check's home folder is empty: Rust as rustup installs it. Its toolchains and the packages cargo has
 * fetched are put back for reading, and a check gets homes of its own for both. Never `~/.cargo` as a whole:
 * `credentials.toml` in it holds sign-ins.
 */
function rustFor(temp: string): { readable: string[]; env: Record<string, string> } {
  const rustup = rustupHome();
  const cargo = process.env.CARGO_HOME || join(homedir(), '.cargo');
  if (!existsSync(rustup) && !existsSync(cargo)) return { readable: [], env: {} };
  const readable: string[] = [];
  // Named with a dot, so that the temporary folder looks empty to whatever lists it.
  const own = (name: string) => {
    const folder = join(temp, `.${name}`);
    mkdirSync(folder);
    return folder;
  };
  const env = { RUSTUP_HOME: own('rustup'), CARGO_HOME: own('cargo'), CARGO_NET_OFFLINE: 'true' };
  const put = (from: string, at: string) => {
    if (!existsSync(from)) return;
    readable.push(realpathSync.native(from));
    symlinkSync(realpathSync.native(from), at);
  };
  put(join(rustup, 'toolchains'), join(env.RUSTUP_HOME, 'toolchains'));
  // A copy: rustup may want to write it, and it names no secret.
  try {
    copyFileSync(join(rustup, 'settings.toml'), join(env.RUSTUP_HOME, 'settings.toml'));
  } catch {
    // Not there, or not to be read: that costs Rust its default toolchain, and nothing else.
  }
  for (const name of ['registry', 'git']) put(join(cargo, name), join(env.CARGO_HOME, name));
  return { readable, env };
}

/**
 * Runs it in the sandbox, in `copy`, with `temp` as its temporary folder. It reads the repository `git`, whose worktree
 * the copy is, and nothing else in the `hidden` folders. exitCode null: it did not start, or was killed.
 */
export async function runCheck(
  command: string[],
  { copy, temp, git, hidden }: { copy: string; temp: string; git: string; hidden: string[] },
  signal: AbortSignal,
): Promise<{ exitCode: number | null; log: string }> {
  const env: Record<string, string> = {};
  for (const name of CHECK_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  // A program looked for in a hidden folder would stop the search there.
  if (env.PATH) env.PATH = env.PATH.split(delimiter).filter((entry) => !isAbsolute(entry) || !hidden.some((folder) => inside(folder, entry))).join(delimiter);
  env.TMPDIR = realpathSync(temp);
  const rust = process.platform === 'linux' ? rustFor(env.TMPDIR) : { readable: [], env: {} };
  Object.assign(env, rust.env);
  const stageOwn = { marker: newMarker(), folders: [copy, temp] };
  const { exitCode, log } = await runStage(sandboxed(command, { writable: [copy, temp], readable: [git, ...rust.readable], hidden }), { cwd: copy, signal, replaceEnv: env }, stageOwn);
  // cargo's own words name `--offline`, which the person never gave.
  const hint = rust.env.CARGO_HOME && exitCode !== 0 && /--offline|offline mode/.test(log) ? OFFLINE_HINT : '';
  return { exitCode: notStarted(exitCode, log) ? null : exitCode, log: log + hint };
}
