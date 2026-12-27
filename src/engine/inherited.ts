// Closes the files that whoever started the service left open (Linux).
import { closeSync, readdirSync, readFileSync } from 'node:fs';

const O_CLOEXEC = 0o2000000;

/**
 * Linux: closes the files that whoever started the service left open. A check would get them too, and reach what is
 * hidden through them. Node opens its own with O_CLOEXEC, which no program started later gets, so those are left alone.
 */
export function closeInherited(): void {
  if (process.platform !== 'linux') return;
  for (const fd of readdirSync('/proc/self/fd').map(Number).filter((number) => number > 2)) {
    try {
      const flags = /^flags:\s*(\d+)/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1] ?? '';
      if (!(parseInt(flags, 8) & O_CLOEXEC)) closeSync(fd);
    } catch (error) {
      // The one that listed them is closed by now.
      if (!['ENOENT', 'EBADF'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
}
