// What a check needs besides the commit under check (SPEC.md, "Check folders" and "Before the build").
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, sep } from 'node:path';
import { executable } from '../connections/detect.ts';
import { git } from './git.ts';
import { run } from './process.ts';
import { sandboxed, checkSees } from './sandbox.ts';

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

/** Whether `path` is `folder` or in it, links followed as far as there is something. */
export function inside(folder: string, path: string): boolean {
  const real = (p: string): string => {
    try {
      return realpathSync.native(p);
    } catch {
      return dirname(p) === p ? p : join(real(dirname(p)), basename(p));
    }
  };
  return `${real(path)}${sep}`.startsWith(real(folder) + sep);
}

/**
 * Whether a check could start `program` in a copy of `base`, a branch or commit, asked without starting
 * anything: a name is looked for in `searched`, the PATH that checks get; a path is an executable file of
 * that commit, or one in a check folder of the project. Nothing of the project's folder counts otherwise,
 * because checks cannot read it. `objects` is the git folder to ask for `base`, where not the project.
 */
export async function canStart(
  project: string,
  base: string,
  program: string,
  checkFolders: string[],
  objects = project,
  searched = process.env.PATH ?? '',
): Promise<boolean> {
  const at = objects === project ? [] : [`--git-dir=${objects}`];
  const ask = (...args: string[]) => git(objects, ...at, '--literal-pathspecs', ...args);
  const outside = (path: string) => !inside(project, path) && executable(path) && checkSees(path, [project]);

  /** A file of the commit, links followed, or of a check folder. */
  async function there(path: string): Promise<boolean> {
    const parts = path.split('/');
    const done: string[] = [];
    for (let links = 0; parts.length; ) {
      const name = parts.shift()!;
      if (name === '' || name === '.') continue;
      if (name === '..') {
        if (!done.pop()) return false;
        continue;
      }
      const here = [...done, name].join('/');
      if (checkFolders.map(withoutSlash).includes(here)) return executable(join(project, here, ...parts));
      // "<mode> <type> <name of the object>\t<path>"
      const [mode, , object = ''] = (await ask('ls-tree', '-z', '--full-tree', base, '--', here)).split(/[ \t]/);
      if (mode === '040000') done.push(name);
      else if (mode === '120000' && ++links <= 40) {
        const target = await ask('cat-file', 'blob', object);
        if (isAbsolute(target)) return outside(join(target, ...parts));
        parts.unshift(...target.split('/'));
      } else return mode === '100755' && parts.length === 0;
    }
    return false;
  }

  if (isAbsolute(program)) return outside(program);
  if (program.includes('/')) return there(program);
  for (const entry of searched.split(delimiter)) {
    if (isAbsolute(entry) ? outside(join(entry, program)) : await there(`${entry}/${program}`)) return true;
  }
  return false;
}

/** For a check's program that is here but that no check could start, the sentence that says so. */
export function unseen(project: string, program: string, searched = process.env.PATH ?? ''): string | undefined {
  const named = isAbsolute(program) ? [program] : program.includes('/') ? [] : searched.split(delimiter).filter(isAbsolute).map((entry) => join(entry, program));
  const path = named.find((it) => !inside(project, it) && executable(it) && !checkSees(it, [project]));
  return path && `Checks cannot see the program ${path}: on Linux, of your home folder a check sees only the folders in PATH. Install the program system-wide, or put its folder, and the one it links to, into PATH; then start Hyperfactory again.`;
}

/** Gives a check's copy its own copy of each check folder. Nothing runs in it yet. */
export async function copyCheckFolders(project: string, folders: string[], copy: string, signal: AbortSignal, hidden: string[]): Promise<void> {
  for (const folder of folders.map(withoutSlash)) {
    const from = realpathSync.native(checkFolder(project, folder));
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
    // Where the disk can, both share the files' content until one is changed.
    const how = process.platform === 'darwin' ? ['-Rc'] : ['-a', '--reflink=auto'];
    const copied = await run(sandboxed(['/bin/cp', ...how, from, to], { writable: [copy], hidden, readable: [from] }), { cwd: copy, signal });
    signal.throwIfAborted();
    if (copied.exitCode !== 0 || !existsSync(to)) throw new Error(`the check folder ${folder} could not be copied: ${copied.log.trim().slice(0, 500)}`);
  }
}
