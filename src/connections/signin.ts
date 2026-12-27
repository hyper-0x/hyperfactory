// Opens a tool's own sign-in in a terminal window, on macOS and Linux.
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { run } from '../engine/process.ts';
import { findProgram, toolEnv } from './detect.ts';
import type { Places } from './detect.ts';
import type { ToolAdapter } from './tools/adapter.ts';

const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;

/** The maker's own command, unmodified, in the home folder. */
function script(tool: ToolAdapter, path: string, places: Places, name: string, { before = '', after = '' } = {}): string {
  const folder = join(places.dataDir, 'sign-in');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, name);
  const command = [path, ...(tool.signInArgs ?? [])].map(quote).join(' ');
  writeFileSync(file, `#!/bin/sh
${before}cd ${quote(places.home)}
PATH="$PATH":${quote(dirname(process.execPath))} ${after ? '' : 'exec '}${command}
${after}`);
  chmodSync(file, 0o700);
  return file;
}

/** Opens it in a Terminal window of macOS. We see nothing of what happens there. */
export async function signIn(tool: ToolAdapter, path: string, open: string, places: Places): Promise<void> {
  const file = script(tool, path, places, `${tool.id}.command`);
  const { exitCode } = await run([open, file], { cwd: dirname(file), signal: AbortSignal.timeout(10_000) });
  if (exitCode !== 0) throw new Error('could not open a Terminal window');
}

/** No terminal window could be opened; the message says what to run oneself. */
export class NoTerminal extends Error {}

// The desktop's choice first. Each gets the command as separate arguments, so nothing is split or read by a shell.
const TERMINALS: [program: string, before: string[]][] = [['xdg-terminal-exec', []], ['x-terminal-emulator', ['-e']], ['gnome-terminal', ['--']], ['konsole', ['-e']]];
/** What a terminal window needs to know of the desktop. No key is among them. */
export const DESKTOP = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_CURRENT_DESKTOP', 'XDG_SESSION_TYPE', 'XDG_DATA_DIRS', 'XDG_CONFIG_DIRS'];
/** How long all terminals together have to run the script: less than the app waits for an answer (15 s). */
const STARTS_WITHIN_MS = 12_000;

/**
 * Whether the terminal runs our script, which says so by making the file `started`: some terminals return at
 * once and run it later, others stay while it runs. One that ends with an error has not. Started on its own:
 * it may stay open as long as the person likes, also after this service ends.
 */
async function opens(command: string[], cwd: string, env: Record<string, string>, started: string, end: number): Promise<boolean> {
  const child = spawn(command[0]!, command.slice(1), { cwd, env, detached: true, stdio: 'ignore' });
  let failed = false;
  child.once('error', () => (failed = true)).once('exit', (code) => (failed ||= code !== 0));
  child.unref();
  for (; performance.now() < end; await sleep(50)) {
    if (existsSync(started)) return true;
    if (failed) return false;
  }
  try {
    process.kill(-child.pid!, 'SIGKILL');
  } catch {
    // It has ended.
  }
  return false;
}

/** Opens it in a terminal window of the Linux desktop. We see nothing of what happens there. */
export async function signInOnLinux(tool: ToolAdapter, path: string, places: Places, within = STARTS_WITHIN_MS): Promise<void> {
  const started = join(places.dataDir, 'sign-in', `${tool.id}.started`);
  // Only the first to run the script goes on: it makes the mark, and fails where there is one.
  const file = script(tool, path, places, `${tool.id}.sh`, { before: `set -C\ntrue 2> /dev/null > ${quote(started)} || exit 0\nset +C\n`, after: `printf '\\nPress Enter to close this window.\\n'\nread -r _ || :\n` });
  const env = toolEnv(places);
  for (const name of DESKTOP) if (process.env[name] !== undefined) env[name] = process.env[name]!;
  rmSync(started, { force: true });
  if (env.DISPLAY || env.WAYLAND_DISPLAY) {
    const end = performance.now() + within;
    for (const [name, before] of TERMINALS) {
      const terminal = findProgram(name, places);
      if (performance.now() >= end) break;
      if (terminal && (await opens([terminal, ...before, '/bin/sh', file], places.home, env, started, end))) return;
    }
  }
  // A terminal that comes late must not sign in after all.
  writeFileSync(started, '');
  const own = [path, ...(tool.signInArgs ?? [])].map((word) => (/^[A-Za-z0-9_./-]+$/.test(word) ? word : quote(word))).join(' ');
  throw new NoTerminal(`No terminal window could be opened. Run this yourself in a terminal: ${own}`);
}
