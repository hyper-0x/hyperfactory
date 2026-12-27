// What the desktop app asks about a project folder, and how it saves the person's choice (SPEC.md,
// "Projects"). `look <folder>` and `save` (the choice as JSON on stdin) each print one line of JSON.
// The app's data folder is FACTORY_APP_DATA. The folder may be hostile.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { executable } from './connections/detect.ts';
import { parseConfig } from './core/guards.ts';
import { checkProject, git } from './engine/git.ts';
import { canStart, findCheckFolders, unseen } from './engine/prepare.ts';
import { run } from './engine/process.ts';
import type { FactoryConfig } from './contract.ts';

const LIMITS = { maxAttempts: 3, maxActiveRuns: 2, stageTimeoutMs: 1_800_000 };
const XCODE_TIMEOUT_MS = 20_000;
const FILE_LIMIT = 1_000_000;
const NO_GIT = 'This Mac has no git yet. Open Terminal, run "xcode-select --install", finish the installation, then choose the folder again.';

/** A reason the person is shown. */
class No extends Error {
  top: string | undefined;
  /** The number of the check it is about, among those that are not empty. */
  check: number | undefined;
  constructor(why: string, about: { top?: string; check?: number } = {}) {
    super(why);
    this.top = about.top;
    this.check = about.check;
  }
}

// git's own words are read below.
process.env.LC_ALL = 'C';

/** What git, or src/engine/git.ts, refused, as the person is told it. */
function refused(error: unknown): No {
  const said = error instanceof Error ? error.message : String(error);
  if (said.includes('dubious ownership')) return new No('Git does not trust this folder, because another user owns it.');
  if (said.includes('not a git repository')) return new No('This folder is not a git project. Choose a folder that git already tracks.');
  if (/^git \S+ failed: /.test(said)) return new No('Git could not read this folder. Try again.');
  return new No(said.charAt(0).toUpperCase() + said.slice(1));
}

/** git as the engine runs it, with its last line end off. */
async function ask(folder: string, ...args: string[]) {
  try {
    return (await git(folder, ...args)).replace(/\n$/, '');
  } catch (error) {
    throw refused(error);
  }
}

/** Without Apple's command line tools, running /usr/bin/git opens an install dialog. So look first. */
async function needGit() {
  const found = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map((d) => join(d, 'git')).find(executable);
  if (!found) throw new No(NO_GIT);
  if (found !== '/usr/bin/git' || process.platform !== 'darwin') return;
  const tools = await run(['/usr/bin/xcode-select', '-p'], { cwd: '/', signal: AbortSignal.timeout(XCODE_TIMEOUT_MS) });
  if (tools.exitCode !== 0) throw new No(NO_GIT);
}

/** The folder as the file system spells it, if a factory could start on it. Writes nothing. */
async function usableFolder(chosen: string): Promise<string> {
  const folder = await topFolder(chosen);
  // What a start would refuse, with the data folder this project gets.
  await checkProject(folder, join(projectFolder(folder), 'data')).catch((error: unknown) => {
    throw refused(error);
  });
  return folder;
}

/** The folder as the file system spells it, if it is the top folder of a git project. */
async function topFolder(folder: string): Promise<string> {
  if (!isAbsolute(folder) || !statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
    throw new No(`This is not a folder, or it is not there any more: ${folder}`);
  }
  await needGit();
  const real = realpathSync.native(folder);
  const where = await ask(real, 'rev-parse', '--is-inside-work-tree', '--is-bare-repository', '--absolute-git-dir', '--show-prefix');
  const [inWorkTree, bare, gitDir = '', prefix] = where.split('\n');
  if (inWorkTree === 'true') {
    if (!prefix) return real;
    const top = await ask(real, 'rev-parse', '--show-toplevel');
    throw new No(`This is a folder inside a project. Choose the project's top folder: ${top}`, { top });
  }
  if (bare === 'true' && realpathSync.native(gitDir) === real) return real;
  throw new No("This is inside git's own folder. Choose the project folder itself.");
}

/** A check as typed, split on spaces; quotes keep spaces together. Never a shell. */
function words(line: string): string[] {
  const all: string[] = [];
  let word: string | null = null;
  let quote = '';
  for (const c of line) {
    if (quote) {
      if (c === quote) quote = '';
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= '';
    } else if (/\s/.test(c)) {
      if (word !== null) all.push(word);
      word = null;
    } else word = (word ?? '') + c;
  }
  if (quote) throw new No(`A quote is not closed in this check: ${line}`);
  if (word !== null) all.push(word);
  return all;
}

/** The line that `words` reads back as this command. */
const unwords = (command: string[]) =>
  command
    .map((w) => {
      if (/^[^\s"']+$/.test(w)) return w;
      if (!w.includes('"')) return `"${w}"`;
      return w.split('"').map((part) => `"${part}"`).join(`'"'`);
    })
    .join(' ');

/** A regular, small file in the project's top folder; anything else is as if it were not there. */
function projectFile(folder: string, name: string): string | null {
  try {
    const path = join(folder, name);
    const stat = statSync(path);
    return stat.isFile() && stat.size <= FILE_LIMIT ? path : null;
  } catch {
    return null;
  }
}

function suggestedChecks(folder: string): string[] {
  const checks: string[] = [];
  const pkg = projectFile(folder, 'package.json');
  try {
    const script: unknown = pkg && JSON.parse(readFileSync(pkg, 'utf8'))?.scripts?.test;
    // What `npm init` writes is not a test.
    if (typeof script === 'string' && script.trim() && !script.includes('no test specified')) checks.push('npm test');
  } catch {
    // A package.json that cannot be read suggests nothing.
  }
  if (projectFile(folder, 'Cargo.toml')) checks.push('cargo test');
  if (projectFile(folder, 'go.mod')) checks.push('go test ./...');
  return checks;
}

/** Checks of a project whose named packages are not installed cannot pass. */
function packagesMissing(folder: string, found: string[]): boolean {
  const pkg = projectFile(folder, 'package.json');
  try {
    const json = pkg && JSON.parse(readFileSync(pkg, 'utf8'));
    const named = Object.keys({ ...json?.dependencies, ...json?.devDependencies }).length;
    return named > 0 && found.length === 0 && !existsSync(join(folder, 'node_modules'));
  } catch {
    return false;
  }
}

function appData(): string {
  const folder = process.env.FACTORY_APP_DATA;
  if (!folder || !isAbsolute(folder)) throw new Error('FACTORY_APP_DATA must be an absolute path');
  return folder;
}

/** `<app data>/projects/<short readable name>-<hash of path>` */
function projectFolder(folder: string): string {
  const name = basename(folder).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'project';
  return join(appData(), 'projects', `${name}-${createHash('sha256').update(folder).digest('hex').slice(0, 16)}`);
}

/** The config saved for this folder; 'damaged' if there is one that cannot be used. */
function saved(folder: string): FactoryConfig | 'damaged' | null {
  try {
    const parsed = parseConfig(JSON.parse(readFileSync(join(projectFolder(folder), 'config.json'), 'utf8')));
    return parsed.ok && parsed.config.repoPath === folder ? parsed.config : 'damaged';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'damaged';
  }
}

/** A branch there is has a commit. */
const hasBranch = async (folder: string, branch: string) =>
  (await ask(folder, 'for-each-ref', '--format=%(refname)', `refs/heads/${branch}`)).split('\n').includes(`refs/heads/${branch}`);

/** Whether git would ignore `node_modules` in a copy of the branch, as a run asks in its copy of the base. */
async function ignoredOn(folder: string, branch: string): Promise<boolean> {
  const copy = mkdtempSync(join(tmpdir(), 'factory-ignore-'));
  try {
    await git(copy, 'init', '-q', '--template=');
    // "<mode> <type> <name of the object>\t<path>"
    const [mode = '', , object = ''] = (await git(folder, 'ls-tree', '--full-tree', `refs/heads/${branch}`, '--', '.gitignore')).split(/[ \t]/);
    if (mode.startsWith('100')) writeFileSync(join(copy, '.gitignore'), await git(folder, 'cat-file', 'blob', object));
    return await git(copy, 'check-ignore', '-q', 'node_modules/').then(() => true, () => false);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

async function look(chosen: string, wanted = '') {
  const folder = await usableFolder(chosen);
  const list = await ask(folder, 'for-each-ref', '--count=500', '--format=%(refname)', 'refs/heads');
  const branches = list.split('\n').filter(Boolean).map((ref) => ref.slice('refs/heads/'.length));
  if (branches.length === 0) throw new No('This project has no commit yet. Make a first commit, then choose the folder again.');
  // Fails when HEAD is on no branch.
  const head = (await git(folder, 'symbolic-ref', '-q', 'HEAD').catch(() => '')).trim().slice('refs/heads/'.length);
  const current = head && (await hasBranch(folder, head)) ? head : (['main', 'master'].find((b) => branches.includes(b)) ?? branches[0]!);
  if (!branches.includes(current)) branches.unshift(current);

  const old = saved(folder);
  const config = old === 'damaged' ? null : old;
  // Only a setup that still works is opened as it is.
  const usable = config !== null && (await hasBranch(folder, config.baseBranch));
  let note: string | undefined;
  if (old === 'damaged') note = 'The saved setup of this project cannot be read. Saving replaces it.';
  else if (config && !usable) note = `The base branch of the saved setup, ${config.baseBranch}, is not there any more.`;
  const found = await findCheckFolders(folder);
  // Yarn's Plug'n'Play keeps the packages elsewhere.
  const pnp = projectFile(folder, '.pnp.cjs') !== null;
  const missing = !pnp && packagesMissing(folder, found);
  const uses = !pnp && (missing || found.includes('node_modules') || (lstatSync(join(folder, 'node_modules'), { throwIfNoEntry: false })?.isDirectory() ?? false));
  const branch = branches.includes(wanted) ? wanted : usable ? config.baseBranch : current;
  const unignored = uses && !(await ignoredOn(folder, branch));
  // Suggested even so: a run then says what is missing before it builds, and works once it is there.
  if (uses && !found.includes('node_modules')) found.push('node_modules');
  const advice = [
    missing && "Install the project's packages first (npm install), otherwise its checks cannot pass.",
    unignored && `git does not ignore node_modules on the branch ${branch}. Add node_modules/ to .gitignore and commit it there, so that the checks can use the installed packages.`,
  ].filter(Boolean);
  return {
    ok: true,
    folder,
    branches,
    branch,
    checks: config ? config.checks.map((c) => unwords(c.command)) : suggestedChecks(folder),
    protectedPaths: config?.protectedPaths ?? [],
    // What was saved, none included, is kept.
    checkFolders: config?.checkFolders ?? found,
    saved: usable ? join(projectFolder(folder), 'config.json') : null,
    note,
    advice: advice.join(' ') || undefined,
  };
}

interface Choice {
  folder: string;
  baseBranch: string;
  checks: string[];
  protectedPaths: string[];
  checkFolders?: string[];
}

const isList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

async function save(choice: Choice) {
  if (typeof choice?.folder !== 'string' || typeof choice.baseBranch !== 'string' || !isList(choice.checks) || !isList(choice.protectedPaths) || !isList(choice.checkFolders ?? [])) {
    throw new Error('not a choice');
  }
  const folder = await usableFolder(choice.folder);
  if (!(await hasBranch(folder, choice.baseBranch))) throw new No(`There is no branch "${choice.baseBranch}" with a commit in this project.`);
  const old = saved(folder);
  const before = old === 'damaged' ? null : old;

  const checks: FactoryConfig['checks'] = [];
  const names = new Set<string>();
  const seen = new Set<string>();
  for (const line of choice.checks.map((c) => c.trim()).filter(Boolean)) {
    const command = words(line);
    if (command.includes('')) throw new No(`A check cannot have an empty part: ${line}`);
    const same = JSON.stringify(command);
    if (seen.has(same)) throw new No(`The same check is listed twice: ${line}`);
    seen.add(same);
    // A name the person gave in the file stays with its command.
    const wanted = before?.checks.find((c) => JSON.stringify(c.command) === same)?.name ?? line;
    let name = wanted;
    for (let i = 2; names.has(name); i++) name = `${wanted} (${i})`;
    names.add(name);
    checks.push({ name, command });
  }
  if (checks.length === 0) throw new No('Add at least one check: a command that tests the project.');

  const protectedPaths = choice.protectedPaths.map((p) => p.trim()).filter(Boolean);
  const outside = protectedPaths.find((p) => p.replace(/\/$/, '').split('/').some((part) => ['', '.', '..'].includes(part)));
  if (outside !== undefined) {
    throw new No(`Write protected files and folders from the project's top folder, such as "docs" or "src/keys.ts". This one is not: ${outside}`);
  }

  const checkFolders = (choice.checkFolders ?? []).map((p) => p.trim()).filter(Boolean);
  for (const [check, { command }] of checks.entries()) {
    const program = command[0]!;
    if (await canStart(folder, `refs/heads/${choice.baseBranch}`, program, checkFolders)) continue;
    const why = unseen(folder, program) ?? (program.includes('/') && !isAbsolute(program)
      ? `"${program}" cannot be run by a check. It must be an executable file committed on the branch "${choice.baseBranch}": commit it there first. If it is an installed tool, add its folder under "Folders the checks need".`
      : `There is no program "${program}" for this check. Check the spelling, or install it first.`);
    throw new No(why, { check });
  }

  const { maxAttempts, maxActiveRuns, stageTimeoutMs } = before ?? LIMITS;
  const parsed = parseConfig({ repoPath: folder, baseBranch: choice.baseBranch, checks, protectedPaths, checkFolders, maxAttempts, maxActiveRuns, stageTimeoutMs });
  if (!parsed.ok) throw new No(`This setup cannot be saved: ${parsed.error}`);

  const project = projectFolder(folder);
  mkdirSync(join(project, 'data'), { recursive: true, mode: 0o700 });
  const file = join(project, 'config.json');
  // Written beside it first and then moved over it, so it is never half there.
  writeFileSync(`${file}.${process.pid}.new`, `${JSON.stringify(parsed.config, null, 2)}\n`);
  renameSync(`${file}.${process.pid}.new`, file);
  return { ok: true, folder, config: file };
}

async function answer() {
  const [what, folder = '', branch] = process.argv.slice(2);
  if (what === 'look') return look(folder, branch);
  if (what === 'save') return save(JSON.parse(await text(process.stdin)));
  throw new Error('use: look <folder>, or save with the choice on stdin');
}

const reply = await answer().catch((error: unknown) => {
  if (error instanceof No) return { ok: false, why: error.message, top: error.top, check: error.check };
  const why = error instanceof Error ? error.message : String(error);
  return { ok: false, why: `The folder could not be read or saved: ${why}` };
});
// The app's reader refuses half of a surrogate pair, which a script's name can hold.
process.stdout.write(`${JSON.stringify(reply, (_, value) => (typeof value === 'string' ? value.toWellFormed() : value))}\n`);
