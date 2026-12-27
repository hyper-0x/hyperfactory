// The folder installed programs go into. Several services may share it (FACTORY_TOOLS; SPEC.md, "Connections").
import { mkdirSync } from 'node:fs';
import { readdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

export const toolsFolder = (dataDir: string, tools?: string): string => resolve(tools || join(dataDir, 'tools'));

/**
 * A lock between programs, on a file that stays: many may hold it `shared`, or one `alone`. The system
 * drops it by itself when its holder dies. Null when another is in the way.
 */
export function lock(file: string, how: 'shared' | 'alone'): (() => void) | null {
  const db = new DatabaseSync(file);
  try {
    if (how === 'alone') db.exec('BEGIN EXCLUSIVE');
    else {
      db.exec('BEGIN');
      db.prepare('SELECT count(*) FROM sqlite_master').get(); // the first read takes the lock
    }
    return () => db.close();
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) return null; // SQLITE_BUSY
    throw error;
  }
}

/** `lock`, waiting for the other one to let go. */
export async function lockSoon(file: string, how: 'shared' | 'alone', ms: number, signal?: AbortSignal): Promise<(() => void) | null> {
  for (const end = performance.now() + ms; ;) {
    const held = lock(file, how);
    if (held || performance.now() > end || signal?.aborted) return held;
    await sleep(100);
  }
}

/**
 * Before a temporary folder `<name>.tmp-*` is made: the mark that one is in use, to be released when it is
 * gone. Leftovers of earlier ones are deleted first, unless another service has one in use right now.
 */
export async function startWork(tools: string, name: string, signal?: AbortSignal): Promise<() => void> {
  mkdirSync(tools, { recursive: true });
  const mark = join(tools, `${name}.installing`);
  const alone = lock(mark, 'alone');
  if (alone) {
    try {
      for (const entry of await readdir(tools)) {
        if (entry.startsWith(`${name}.tmp-`)) await rm(join(tools, entry), { recursive: true, force: true });
      }
    } finally {
      alone();
    }
  }
  // Another service may be deleting leftovers, which takes a while for a big one.
  const held = await lockSoon(mark, 'shared', 120_000, signal);
  if (!held) throw new Error(`${tools} is busy; try again in a minute`);
  return held;
}

/**
 * Moves a finished install to its place in one step. When another service's is there already (`ready`),
 * that one stays and this one is left where it is.
 */
export async function putInPlace(from: string, folder: string, ready: () => boolean, signal?: AbortSignal): Promise<void> {
  if (ready()) return;
  const release = await lockSoon(`${folder}.lock`, 'alone', 10_000, signal);
  if (!release) {
    if (ready()) return;
    throw new Error(`${folder} is in use`);
  }
  try {
    if (ready()) return;
    // What is there does not work. Removes a link itself, not what it points to.
    await rm(folder, { recursive: true, force: true });
    await rename(from, folder);
  } finally {
    release();
  }
}
