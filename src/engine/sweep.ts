/**
 * Ends what a stage's processes left running outside their process group (SPEC.md, "Known limits of
 * codex"). A process is the stage's if it carries the stage's marker in its environment, or works in one
 * of the stage's own folders: macOS does not show the environment of its own programs (`sleep`, `sh`).
 * Best effort: one that does neither is not found. Pids are killed straight after they are listed, so
 * there is next to no time for one to be given to another process. macOS only: on Linux the sandbox itself does it.
 */
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { sep } from 'node:path';
import { run } from './process.ts';
import type { ProcessOptions, ProcessResult } from './process.ts';
import { isMounted } from './sandbox-linux.ts';

export const MARKER = 'FACTORY_STAGE';
export const newMarker = (): string => randomUUID();

const ROUNDS = 3;

async function list(command: string[]): Promise<string> {
  const options = { cwd: '/', replaceEnv: {}, keepStdout: true, signal: AbortSignal.timeout(10_000) };
  return (await run(command, options)).stdout;
}

async function leftovers(marker: string, folders: string[]): Promise<number[]> {
  const [environments, directories] = await Promise.all([
    list(['/bin/ps', '-axEww', '-o', 'pid=,command=']),
    list(['/usr/sbin/lsof', '-a', '-n', '-P', '-w', '-u', String(process.getuid?.()), '-d', 'cwd', '-Fpn']),
  ]);
  const found = new Set<number>();
  for (const line of environments.split('\n')) {
    if (line.includes(` ${MARKER}=${marker}`)) found.add(parseInt(line, 10));
  }
  let pid = 0;
  for (const line of directories.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && folders.some((folder) => `${line.slice(1)}${sep}`.startsWith(folder + sep))) {
      found.add(pid);
    }
  }
  found.delete(process.pid);
  return [...found].filter((id) => id > 1);
}

// How often a Linux sandbox is made before we give up.
const TRIES = 3;

/** `run`, then nothing of it left. `folders` are the stage's alone and must exist. */
export async function runStage(
  command: string[],
  options: ProcessOptions & { replaceEnv: Record<string, string> },
  stage: { marker: string; folders: string[] },
): Promise<ProcessResult> {
  // The kernel has already ended everything in a Linux sandbox.
  if (process.platform === 'linux') {
    const said: string[] = [];
    for (let tries = 1; ; tries++) {
      const result = await run(command, { ...options, sign: true, replaceEnv: { ...options.replaceEnv, [MARKER]: stage.marker } });
      // Bubblewrap goes through the mounts one by one, and one that goes meanwhile stops it. Only when the command
      // was never started, so that no words of its own can have it started again.
      if (result.started || !result.exitCode || !/^bwrap: Can't /.test(result.log)) return result;
      said.push(result.log.trim().split('\n')[0]!.slice(0, 300));
      if (tries < TRIES) continue;
      // The same words each time, about nothing that has gone, are a fault that stays: told as any other (linuxFailure).
      const named = /remount "\/newroot(\/[^"]+)"/.exec(said.at(-1)!)?.[1];
      if (new Set(said).size === 1 && !(named && !isMounted(named))) return result;
      throw new Error(`the sandbox could not be made, as a drive or a mounted folder of this computer changed each of ${TRIES} times, so nothing was run; try again (${said.at(-1)})`);
    }
  }
  const folders = stage.folders.map((folder) => realpathSync.native(folder));
  const result = await run(command, { ...options, replaceEnv: { ...options.replaceEnv, [MARKER]: stage.marker } });
  for (let round = 0; round < ROUNDS; round++) {
    const found = await leftovers(stage.marker, folders);
    if (found.length === 0) break;
    for (const pid of found) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
  return result;
}
