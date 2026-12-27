import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { run } from '../engine/process.ts';
import { findProgram, toolEnv } from './detect.ts';
import type { Places } from './detect.ts';
import type { ToolAdapter } from './tools/adapter.ts';

const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;

/** The maker's own command, unmodified, in the home folder. */
function script(tool: ToolAdapter, path: string, places: Places, name: string, after = ''): string {
  const folder = join(places.dataDir, 'sign-in');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, name);
  const command = [path, ...(tool.signInArgs ?? [])].map(quote).join(' ');
  writeFileSync(file, `#!/bin/sh
cd ${quote(places.home)}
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
const DESKTOP = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_CURRENT_DESKTOP', 'XDG_SESSION_TYPE', 'XDG_DATA_DIRS', 'XDG_CONFIG_DIRS'];
/** A terminal that cannot open a window fails at once; one that stays is showing it. */
const FAILS_WITHIN_MS = 2000;

/** Started on its own: it may stay open as long as the person likes, also after this service ends. */
function opens(command: string[], cwd: string, env: Record<string, string>): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command[0]!, command.slice(1), { cwd, env, detached: true, stdio: 'ignore' });
    const timer = setTimeout(() => resolve(true), FAILS_WITHIN_MS);
    const done = (opened: boolean) => {
      clearTimeout(timer);
      resolve(opened);
    };
    child.once('error', () => done(false)).once('exit', (code) => done(code === 0));
    child.unref();
  });
}

/** Opens it in a terminal window of the Linux desktop. We see nothing of what happens there. */
export async function signInOnLinux(tool: ToolAdapter, path: string, places: Places): Promise<void> {
  const file = script(tool, path, places, `${tool.id}.sh`, `printf '\\nPress Enter to close this window.\\n'\nread -r _ || :\n`);
  const env = toolEnv(places);
  for (const name of DESKTOP) if (process.env[name] !== undefined) env[name] = process.env[name]!;
  if (env.DISPLAY || env.WAYLAND_DISPLAY) {
    for (const [name, before] of TERMINALS) {
      const terminal = findProgram(name, places);
      if (terminal && (await opens([terminal, ...before, '/bin/sh', file], places.home, env))) return;
    }
  }
  const own = [path, ...(tool.signInArgs ?? [])].map((word) => (/^[A-Za-z0-9_./-]+$/.test(word) ? word : quote(word))).join(' ');
  throw new NoTerminal(`No terminal window could be opened. Run this yourself in a terminal: ${own}`);
}
