// Finds and stops the processes that a process started, and theirs.
/** Linux only; elsewhere nothing is found. macOS stops what a stage leaves with sweep.ts. */
import { readdirSync, readFileSync } from 'node:fs';

/** `start` tells it from a later process that was given the same number. */
export interface Process { pid: number; start: string }

function look(pid: number): (Process & { state: string }) | null {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // After the name, which may hold anything: field 3 is the state, 22 the start time.
    const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
    return { pid, state: fields[0]!, start: fields[19]! };
  } catch {
    return null;
  }
}

/** The processes started by `pid`, by those, and so on. */
export function descendants(pid: number): Process[] {
  if (process.platform !== 'linux') return [];
  try {
    const children = readdirSync(`/proc/${pid}/task`)
      .flatMap((thread) => readFileSync(`/proc/${pid}/task/${thread}/children`, 'utf8').split(' ').filter(Boolean).map(Number));
    return children.flatMap((child) => [look(child) ?? [], descendants(child)].flat());
  } catch {
    return []; // gone meanwhile
  }
}

/** False also for one that has ended and only waits to be collected. */
export function running({ pid, start }: Process): boolean {
  const now = look(pid);
  return now !== null && now.start === start && !['Z', 'X'].includes(now.state);
}

export function end(one: Process): void {
  if (!running(one)) return;
  try {
    process.kill(one.pid, 'SIGKILL');
  } catch {
    // already gone, or not ours to stop
  }
}
