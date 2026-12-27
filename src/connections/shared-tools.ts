// The folder installed programs go into. Several services may share it (FACTORY_TOOLS; SPEC.md, "Connections").
import { randomBytes } from 'node:crypto';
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
 * Moves a finished install to its place. When another service's is there already (`ready`), that one stays
 * and this one is left where it is. What does not do is moved aside, not deleted where it stands: a service
 * that dies part way leaves a whole install or none, never half of one. `steps`: for tests.
 */
export async function putInPlace(from: string, folder: string, ready: () => boolean, signal?: AbortSignal, steps = { rename, rm }): Promise<void> {
  if (ready()) return;
  const release = await lockSoon(`${folder}.lock`, 'alone', 10_000, signal);
  if (!release) {
    if (ready()) return;
    throw new Error(`${folder} is in use`);
  }
  // A leftover by its name, so the next install deletes it if we do not get to it.
  const aside = `${folder}.tmp-replaced-${randomBytes(4).toString('hex')}`;
  let there = true;
  try {
    if (ready()) return;
    await steps.rename(folder, aside).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      there = false;
    });
    try {
      await steps.rename(from, folder);
    } catch (error) {
      if (there) await steps.rename(aside, folder);
      throw error;
    }
  } finally {
    release();
  }
  // Removes a link itself, not what it points to. The new one is in place: a failure here is not the install's.
  if (there) await steps.rm(aside, { recursive: true, force: true }).catch(() => {});
}
