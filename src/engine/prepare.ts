// What a check needs besides the commit under check (SPEC.md, "Check folders" and "Before the build").
import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import { executable } from '../connections/detect.ts';
import type { CheckConfig } from '../contract.ts';
import { git } from './git.ts';
import { run } from './process.ts';
import { sandboxed } from './sandbox.ts';

const withoutSlash = (path: string) => path.replace(/\/$/, '');

/** The project's ignored folders named `node_modules`, but none inside another, as git lists them. */
export async function findCheckFolders(project: string): Promise<string[]> {
  if ((await git(project, 'rev-parse', '--is-inside-work-tree')).trim() !== 'true') return [];
  const listed = await git(project, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory');
  return listed
    .split('\0')
    .filter((path) => {
      const parts = path.split('/');
      // A folder ends in "/", so the last part is empty.
      return parts.at(-1) === '' && parts.indexOf('node_modules') >= 0 && parts.indexOf('node_modules') === parts.length - 2;
    })
    .map(withoutSlash)
    .filter((path) => lstatSync(join(project, path), { throwIfNoEntry: false })?.isDirectory());
}

/**
 * Whether a check's program can be started from `folder`: a name is looked for in `searched`, the PATH that
 * checks get; a path counts from the folder.
 */
export function hasProgram(program: string, folder: string, searched = process.env.PATH ?? ''): boolean {
  if (program.includes('/')) return executable(resolve(folder, program));
  return searched.split(delimiter).some((entry) => executable(resolve(folder, entry, program)));
}

/** The project's check folder: a real folder, reached through no link. */
export function checkFolder(project: string, folder: string): string {
  let at = project;
  for (const part of withoutSlash(folder).split('/')) {
    at = join(at, part);
    const stat = lstatSync(at, { throwIfNoEntry: false });
    if (!stat) throw new Error(`${withoutSlash(folder)} is not in the project: install its packages first (npm install), then retry`);
    if (!stat.isDirectory()) throw new Error(`the check folder ${withoutSlash(folder)} is not a real folder of the project`);
  }
  return at;
}

/** Fails for a check whose program is not there. `base` is a copy of the run's base commit. */
export function assertPrograms(project: string, checks: CheckConfig[], folders: string[], base: string): void {
  for (const { command } of checks) {
    const program = command[0]!;
    const path = resolve(base, program);
    const installed = folders.some((folder) => path.startsWith(resolve(base, folder) + sep));
    if (!hasProgram(program, installed ? project : base)) {
      throw new Error(`the check "${command.join(' ')}" cannot start: there is no program ${program}`);
    }
  }
}

/** Gives a check's copy its own copy of each check folder. Nothing runs in it yet. */
export async function copyCheckFolders(project: string, folders: string[], copy: string, signal: AbortSignal): Promise<void> {
  for (const folder of folders.map(withoutSlash)) {
    const from = checkFolder(project, folder);
    const to = join(copy, folder);
    let at = copy;
    for (const part of folder.split('/')) {
      at = join(at, part);
      const stat = lstatSync(at, { throwIfNoEntry: false });
      if (stat && (at === to || !stat.isDirectory())) {
        throw new Error(`the commit has something of its own where the check folder ${folder} belongs`);
      }
    }
    mkdirSync(dirname(to), { recursive: true });
    const copied = await run(sandboxed(['/bin/cp', '-Rc', from, to], { writable: [copy] }), { cwd: copy, signal });
    signal.throwIfAborted();
    if (copied.exitCode !== 0 || !existsSync(to)) throw new Error(`the check folder ${folder} could not be copied: ${copied.log.trim().slice(0, 500)}`);
  }
}
