/** The one way a check is run, by the engine and by the self-test. */
import { realpathSync } from 'node:fs';
import { notStarted, sandboxed } from './sandbox.ts';
import { newMarker, runStage } from './sweep.ts';

/** All that a check sees of the factory's environment, so no key reaches it. */
const CHECK_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM'];

/** Runs it in the sandbox, in `copy`, with `temp` as its temporary folder. exitCode null: it did not start, or was killed. */
export async function runCheck(
  command: string[],
  { copy, temp, gitFolder }: { copy: string; temp: string; gitFolder: string },
  signal: AbortSignal,
): Promise<{ exitCode: number | null; log: string }> {
  const env: Record<string, string> = {};
  for (const name of CHECK_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  env.TMPDIR = realpathSync(temp);
  const stageOwn = { marker: newMarker(), folders: [copy, temp] };
  const { exitCode, log } = await runStage(sandboxed(command, { writable: [copy, temp], gitFolder }), { cwd: copy, signal, replaceEnv: env }, stageOwn);
  return { exitCode: notStarted(exitCode, log) ? null : exitCode, log };
}
