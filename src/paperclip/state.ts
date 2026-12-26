// What is remembered between starts: <dataDir>/paperclip.json.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Saved {
  /** The user's switch. */
  enabled: boolean;
  companyId: string | null;
  agentId: string | null;
  /** By run id: the task status last written for it. */
  told: Record<string, string>;
}

/** `unreadable`: there is a file, but not one we can read. Then nothing is written, so it stays as it is. */
export function openState(dataDir: string): { saved: Saved; unreadable: boolean; save(): void } {
  const file = join(dataDir, 'paperclip.json');
  let saved: Saved = { enabled: false, companyId: null, agentId: null, told: {} };
  let unreadable = false;
  try {
    const read: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof read !== 'object' || read === null || Array.isArray(read)) throw new Error('not an object');
    saved = { ...saved, ...(read as Partial<Saved>) };
  } catch (error) {
    unreadable = (error as NodeJS.ErrnoException).code !== 'ENOENT'; // not there yet
  }
  return {
    saved,
    unreadable,
    save() {
      if (unreadable) return;
      writeFileSync(`${file}.tmp`, JSON.stringify(saved));
      renameSync(`${file}.tmp`, file);
    },
  };
}
