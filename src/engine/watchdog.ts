// Started by process.ts. Reads "+pid" and "-pid" lines for process groups; when the pipe
// closes, the factory is gone and whatever is left is killed.
import { descendants } from './descendants.ts';

const groups = new Set<number>();
let buffer = '';

process.stdin.setEncoding('utf8');
process.stdin.on('data', (text: string) => {
  const lines = (buffer + text).split('\n');
  buffer = lines.pop() ?? '';
  for (const line of lines) {
    const pid = Number(line.slice(1));
    if (line.startsWith('+')) groups.add(pid);
    else groups.delete(pid);
  }
});
process.stdin.on('close', () => {
  // Linux: a sandbox is a group of its own.
  const inside = [...groups].flatMap(descendants);
  for (const pid of [...[...groups].map((group) => -group), ...inside]) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
});
