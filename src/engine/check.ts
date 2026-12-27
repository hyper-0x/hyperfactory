/** The one way a check is run, by the engine and by the self-test. */
import { realpathSync } from 'node:fs';
import { delimiter, isAbsolute } from 'node:path';
import { inside } from './prepare.ts';
import { notStarted, sandboxed } from './sandbox.ts';
import { newMarker, runStage } from './sweep.ts';

/** All that a check sees of the factory's environment, so no key reaches it. */
const CHECK_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM'];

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
  const stageOwn = { marker: newMarker(), folders: [copy, temp] };
  const { exitCode, log } = await runStage(sandboxed(command, { writable: [copy, temp], readable: [git], hidden }), { cwd: copy, signal, replaceEnv: env }, stageOwn);
  return { exitCode: notStarted(exitCode, log) ? null : exitCode, log };
}
