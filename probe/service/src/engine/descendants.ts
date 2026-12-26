/** Linux only; elsewhere nothing is found. macOS stops what a stage leaves with sweep.ts. */
import { readdirSync, readFileSync } from 'node:fs';

/** The processes started by `pid`, by those, and so on. */
export function descendants(pid: number): number[] {
  if (process.platform !== 'linux') return [];
  try {
    const children = readdirSync(`/proc/${pid}/task`)
      .flatMap((thread) => readFileSync(`/proc/${pid}/task/${thread}/children`, 'utf8').split(' ').filter(Boolean).map(Number));
    return children.flatMap((child) => [child, ...descendants(child)]);
  } catch {
    return []; // gone meanwhile
  }
}

/** False also for one that has ended and only waits to be collected. */
export function running(pid: number): boolean {
  try {
    return !/\) [ZX] /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}
