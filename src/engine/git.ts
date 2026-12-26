import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { run } from './process.ts';

/** Characters of diff that are reviewed or shown. */
export const DIFF_LIMIT = 1_000_000;
const TIMEOUT_MS = 120_000;

/** For every git we start, and every git a tool starts: it fetches nothing and waits for nobody. */
export const LOCKED_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  // A partial clone would fetch what it lacks, from its own address and with the user's sign-ins.
  GIT_NO_LAZY_FETCH: '1',
  // No protocol of that name exists, so no address can be used.
  GIT_ALLOW_PROTOCOL: 'none',
  GIT_PAGER: 'cat',
  // ":" is git's own name for "no editor".
  GIT_EDITOR: ':',
  GIT_SEQUENCE_EDITOR: ':',
};

const identity = {
  GIT_AUTHOR_NAME: 'Factory',
  GIT_AUTHOR_EMAIL: 'factory@localhost',
  GIT_COMMITTER_NAME: 'Factory',
  GIT_COMMITTER_EMAIL: 'factory@localhost',
  ...LOCKED_ENV,
};

const OFF = [
  'core.hooksPath=/dev/null', 'core.fsmonitor=false', 'commit.gpgsign=false', 'gc.auto=0', 'maintenance.auto=false',
  'submodule.recurse=false',
].flatMap((setting) => ['-c', setting]);

function exec(cwd: string, args: string[], signal?: AbortSignal, maxStdout?: number) {
  const command = ['git', '--no-pager', ...OFF, ...args];
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const either = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return run(command, { cwd, env: identity, keepStdout: true, maxStdout, signal: either });
}

async function must(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  const result = await exec(cwd, args, signal);
  if (result.exitCode !== 0) {
    const name = args.find((arg) => !arg.startsWith('--git-dir=') && !arg.startsWith('--work-tree='));
    throw new Error(`git ${name} failed: ${result.log.trim()}`);
  }
  return result.stdout;
}

export function git(cwd: string, ...args: string[]): Promise<string> {
  return must(cwd, args);
}

export async function revParse(cwd: string, ref: string, signal?: AbortSignal): Promise<string> {
  return (await must(cwd, ['rev-parse', '--verify', `${ref}^{commit}`], signal)).trim();
}

/** Untrusted text for a message: one line, printable, short. */
const clean = (text: string): string => text.replace(/[^\x20-\x7e]/g, '?').slice(0, 200);

/**
 * The factory's own repository for one project. All copies, run branches, diffs and commits live in it, so
 * that no setting of the project is ever read while working on them. It borrows the project's objects.
 */
export interface Repo {
  /** The top folder of the user's project. Only `rev-parse` and, at publishing, `update-ref` run there. */
  project: string;
  /** Our bare repository. Only we write its settings. */
  git: string;
  /** The project's git folder. */
  common: string;
}

const line = async (cwd: string, args: string[]) => (await must(cwd, args)).replace(/\n$/, '');
const ours = (repo: Repo, ...args: string[]) => [`--git-dir=${repo.git}`, ...args];

/** The commit a branch is at, if there is one. */
async function tip(cwd: string, args: string[], ref: string, signal?: AbortSignal): Promise<string | undefined> {
  const found = await exec(cwd, [...args, 'rev-parse', '-q', '--verify', `${ref}^{commit}`], signal);
  return found.exitCode === 0 ? found.stdout.trim() : undefined;
}

/** A shallow project's cut history is cut in ours too. Only a real file is read: it could be a link to anything. */
function takeShallow(repo: Repo): void {
  const from = join(repo.common, 'shallow');
  const to = join(repo.git, 'shallow');
  if (lstatSync(from, { throwIfNoEntry: false })?.isFile()) {
    // Another run's git may be reading it.
    copyFileSync(from, `${to}.new`);
    renameSync(`${to}.new`, to);
  } else rmSync(to, { force: true });
}

/** Makes our repository for the project, or writes its settings anew. Branches and commits in it stay. */
export async function openRepo(project: string, dataDir: string): Promise<Repo> {
  const common = await line(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const format = await line(project, ['rev-parse', '--show-object-format']);
  const name = createHash('sha256').update(realpathSync.native(project)).digest('hex').slice(0, 16);
  const repo = { project, common, git: join(resolve(dataDir), 'git', `${name}.git`) };
  mkdirSync(repo.git, { recursive: true });
  // Without these `init` starts them over.
  for (const made of ['config', 'HEAD', 'info']) rmSync(join(repo.git, made), { recursive: true, force: true });
  await must(repo.git, ['init', '-q', '--bare', '--template=', `--object-format=${format}`, repo.git]);
  // git-lfs keeps the large files where the user's are, and asks no address for more, whatever `.lfsconfig` says.
  await must(repo.git, ours(repo, 'config', 'lfs.storage', join(common, 'lfs')));
  await must(repo.git, ours(repo, 'config', 'lfs.url', 'none://the-factory-fetches-nothing'));
  const objects = join(common, 'objects');
  mkdirSync(join(repo.git, 'objects/info'), { recursive: true });
  // One path to a line, read as it stands; only a line break needs git's quoted form.
  const borrowed = objects.includes('\n') ? `"${objects.replace(/[\\"]/g, '\\$&').replaceAll('\n', '\\n')}"` : objects;
  writeFileSync(join(repo.git, 'objects/info/alternates'), `${borrowed}\n`);
  takeShallow(repo);
  return repo;
}

/** `cut`: the diff was longer than DIFF_LIMIT and `text` is only its start. */
export async function diff(repo: Repo, from: string, to: string, signal?: AbortSignal): Promise<{ text: string; cut: boolean }> {
  const args = ['diff', '--text', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
  args.push('--ignore-submodules=none', '--submodule=short', from, to, '--');
  const result = await exec(repo.git, ours(repo, ...args), signal, DIFF_LIMIT);
  if (result.exitCode !== 0 && !result.overflow) throw new Error(`git diff failed: ${result.log.trim()}`);
  return { text: result.stdout, cut: result.overflow };
}

export async function changedFiles(repo: Repo, from: string, to: string, signal?: AbortSignal): Promise<string[]> {
  const args = ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', from, to, '--'];
  return (await must(repo.git, ours(repo, ...args), signal)).split('\0').filter(Boolean);
}

function assertFolderOrMissing(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error(`worktree path is not a real folder: ${path}`);
}

/**
 * Options for git in a worktree. The worktree is untrusted, its `.git` file included,
 * so git is told where everything is and never discovers it.
 */
function inWorktree(repo: Repo, path: string): string[] {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`worktree path is not a real folder: ${path}`);
  }
  return [`--git-dir=${join(repo.git, 'worktrees', basename(path))}`, `--work-tree=${path}`];
}

/** The paths where the index has a submodule. */
async function submodules(path: string, at: string[], signal?: AbortSignal): Promise<string[]> {
  return (await must(path, [...at, 'ls-files', '--stage', '-z'], signal))
    .split('\0')
    .filter((entry) => entry.startsWith('160000 '))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1));
}

export async function headSha(repo: Repo, path: string, signal?: AbortSignal): Promise<string> {
  const at = inWorktree(repo, path);
  return (await must(path, [...at, 'rev-parse', '--verify', 'HEAD^{commit}'], signal)).trim();
}

/**
 * Commits what the build left. The copy must still be on `branch`, and nothing since `baseSha`
 * may have added a nested repository.
 */
export async function commitAll(
  repo: Repo,
  path: string,
  message: string,
  { branch, baseSha }: { branch: string; baseSha: string },
  signal?: AbortSignal,
): Promise<void> {
  const at = inWorktree(repo, path);
  // Fails with no output when HEAD is detached.
  const head = await exec(path, [...at, 'symbolic-ref', '-q', 'HEAD'], signal);
  if (head.stdout.trim() !== `refs/heads/${branch}`) throw new Error(`the build left the branch ${branch}`);
  // To see whether a submodule changed, `add` runs `git status` inside it, with the settings found there
  // and without ours. The copy came with the folder empty, so a repository in it is the build's own.
  for (const submodule of await submodules(path, at, signal)) {
    if (lstatSync(join(path, submodule, '.git'), { throwIfNoEntry: false })) {
      throw new Error(`the build put a git repository into the submodule ${clean(submodule)}`);
    }
  }
  await must(path, [...at, 'add', '-A'], signal);
  // Against baseSha, not HEAD: a worker may have committed by itself.
  const raw = await must(path, [...at, 'diff', '--no-ext-diff', '--no-textconv', '--cached', '--raw', '-z', '--no-renames', '--ignore-submodules=none', baseSha, '--'], signal);
  // Pairs of ":oldmode newmode oldsha newsha status" and path.
  const fields = raw.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (fields[i]?.split(' ')[1] === '160000') {
      throw new Error(`the build added a nested git repository: ${fields[i + 1]}`);
    }
  }
  const staged = await exec(path, [...at, 'diff', '--no-ext-diff', '--no-textconv', '--cached', '--quiet', '--ignore-submodules=none', 'HEAD', '--'], signal);
  if (staged.exitCode !== 0) await must(path, [...at, 'commit', '-q', '-m', message], signal);
}

/** Removes a folder and what is in it. Symlinks are removed, never followed. */
export async function deleteFolder(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch {
    // A check can leave behind file flags, ACLs or folders without write permission.
    await run(['/usr/bin/chflags', '-R', '-P', '0', path], { cwd: '/' });
    await run(['/bin/chmod', '-R', '-P', '-N', path], { cwd: '/' });
    await run(['/bin/chmod', '-R', '-P', 'u+rwX', path], { cwd: '/' });
    await rm(path, { recursive: true, force: true });
  }
}

const turns = new Map<string, Promise<unknown>>();

/**
 * One `git worktree` command at a time per repository: each reads the entries of all worktrees,
 * and fails on one that another command is still writing.
 */
function inTurn<T>(repo: string, work: () => Promise<T>): Promise<T> {
  const mine = (turns.get(repo) ?? Promise.resolve()).then(work);
  turns.set(repo, mine.catch(() => {}));
  return mine;
}

/** Fails when nothing is registered at the path, which is fine. */
async function unregister(repo: Repo, path: string): Promise<void> {
  await inTurn(repo.git, () => exec(repo.git, ours(repo, 'worktree', 'remove', '-f', '-f', path)));
}

/**
 * A new copy at a random path inside the run's folder, never used again; the name is also git's
 * name for the worktree. With `branch` it is on that branch, created from `baseSha` the first
 * time; with `sha` it is detached there.
 */
export async function addCopy(
  repo: Repo,
  runFolder: string,
  at: { branch: string; baseSha: string } | { sha: string },
  signal?: AbortSignal,
): Promise<string> {
  assertFolderOrMissing(runFolder);
  mkdirSync(runFolder, { recursive: true });
  takeShallow(repo);
  const path = join(runFolder, randomUUID());
  let target: string[];
  let commit: string;
  if ('sha' in at) {
    commit = at.sha;
    target = ['--detach', path, at.sha];
  } else {
    const ref = `refs/heads/${at.branch}`;
    const known = await tip(repo.git, ours(repo), ref, signal);
    // A run from before the factory had a repository of its own has its branch in the project.
    commit = known ?? (await tip(repo.project, [], ref, signal)) ?? at.baseSha;
    // -f: an earlier copy that could not be deleted may still hold the branch.
    target = known ? ['-f', path, at.branch] : ['-b', at.branch, path, commit];
  }
  try {
    await inTurn(repo.git, () => must(repo.git, ours(repo, 'worktree', 'add', '-q', ...target), signal));
  } catch (error) {
    if (!(error instanceof Error) || !(await lacksObjects(repo, commit, signal))) throw error;
    throw new Error(
      'the project is a partial clone and lacks files that the copy needs, and the factory fetches nothing. ' +
        'Only if you trust this project and its address, fetch them once yourself, with the base branch checked out: ' +
        `git -c core.hooksPath=/dev/null -C '${repo.project.replaceAll("'", "'\\''")}' backfill\n${error.message}`,
    );
  }
  if ('branch' in at) {
    // A tool that writes files only cannot then fill a submodule's folder with a repository of its own.
    for (const submodule of await submodules(path, inWorktree(repo, path), signal)) chmodSync(join(path, submodule), 0o555);
  }
  return path;
}

/** Whether this is a partial clone without all of the files of `commit`. */
async function lacksObjects(repo: Repo, commit: string, signal?: AbortSignal): Promise<boolean> {
  const packs = join(repo.common, 'objects/pack');
  if (!existsSync(packs) || !readdirSync(packs).some((name) => name.endsWith('.promisor'))) return false;
  const listed = await exec(repo.git, ours(repo, 'rev-list', '--objects', '--no-walk', '--missing=print', commit, '--'), signal);
  return /^\?/m.test(listed.stdout);
}

/**
 * Newer git runs hooks named in settings, which `core.hooksPath` does not stop. One of the project's that
 * would run when we create the branch is refused.
 */
async function assertNoRefHook(project: string, signal?: AbortSignal): Promise<void> {
  const listed = await exec(project, ['config', '--show-scope', '-z', '--get-regexp', '^hook\\..*\\.(command|event)$'], signal);
  // Pairs of scope and "name\nvalue".
  const fields = listed.stdout.split('\0');
  const settings = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [key = '', ...value] = fields[i + 1]!.split('\n');
    settings.push({ scope: fields[i]!, hook: key.slice(0, key.lastIndexOf('.')), key, value: value.join('\n') });
  }
  const onRefs = new Set(settings.filter((s) => s.key.endsWith('.event') && s.value === 'reference-transaction').map((s) => s.hook));
  const found = settings.find((s) => onRefs.has(s.hook) && s.scope !== 'system' && s.scope !== 'global');
  if (found) {
    throw new Error(
      `the project's git settings have a hook that would run when the branch is created ("${clean(found.key)}"). ` +
        'Remove it from the project, then publish again.',
    );
  }
}

/**
 * Brings the approved commit into the project, as the branch `branch`. The new objects go in with our
 * settings, not the project's; only the branch is made by git in the project.
 */
export async function publish(
  repo: Repo,
  { branch, baseSha, sha }: { branch: string; baseSha: string; sha: string },
  signal?: AbortSignal,
): Promise<void> {
  const ref = `refs/heads/${branch}`;
  // A run from before the factory had a repository of its own has its branch in the project.
  const at = (await tip(repo.git, ours(repo), ref, signal)) ?? (await tip(repo.project, [], ref, signal));
  if (at !== sha) throw new Error(`${branch} no longer points at the approved commit`);
  await assertNoRefHook(repo.project, signal);
  // When the first fails, the pack is cut short and the second refuses it.
  const script =
    'git --git-dir="$1" pack-objects --revs --stdout -q --thin |\n' +
    'GIT_OBJECT_DIRECTORY="$2" git --git-dir="$1" index-pack --stdin --fix-thin --strict';
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const moved = await run(['/bin/sh', '-c', script, 'sh', repo.git, join(repo.common, 'objects')], {
    cwd: repo.git,
    env: identity,
    input: `${sha}\n^${baseSha}\n`,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (moved.exitCode !== 0) throw new Error(`could not copy the commit into the project: ${moved.log.trim()}`);
  if ((await tip(repo.project, [], ref, signal)) === sha) return;
  // The empty old value: only if there is no such branch.
  const made = await exec(repo.project, ['update-ref', '--no-deref', ref, sha, ''], signal);
  if (made.exitCode !== 0) throw new Error(`could not create ${branch} in the project: ${made.log.trim()}`);
}

/** Deletes one copy. Never fails a stage: what stays is tried again when the run ends. */
export async function removeCopy(repo: Repo, path: string): Promise<void> {
  try {
    await deleteFolder(path);
    await unregister(repo, path);
  } catch (error) {
    console.error(`factory: could not delete ${path}:`, error);
  }
}

/** Deletes the run's folder and whatever copies are left in it. Does nothing when it is not there. */
export async function removeRunFolder(repo: Repo, path: string): Promise<void> {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  const copies = stat.isDirectory() ? readdirSync(path) : [];
  await deleteFolder(path);
  for (const name of copies) await unregister(repo, join(path, name));
}

/** Unregisters copies below `folder` that are gone, after a crash. */
export async function forgetLostCopies(repo: Repo, folder: string): Promise<void> {
  const root = realpathSync(folder) + sep;
  const listed = await inTurn(repo.git, () => must(repo.git, ours(repo, 'worktree', 'list', '--porcelain', '-z')));
  for (const entry of listed.split('\0')) {
    if (!entry.startsWith('worktree ')) continue;
    const path = entry.slice('worktree '.length);
    if ((path.startsWith(root) || path.startsWith(folder + sep)) && !existsSync(path)) await unregister(repo, path);
  }
}
