// All git work: our own copy of the project, worktrees, commits, diffs and publishing a branch.
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { run } from './process.ts';

/** Characters of diff that are reviewed or shown. */
export const DIFF_LIMIT = 1_000_000;
const TIMEOUT_MS = 120_000;
/** The first fetch of a large project takes long. */
const FETCH_TIMEOUT_MS = 30 * 60_000;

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
  // A graph file can say that a commit has another tree than it has.
  'core.commitGraph=false',
  // Commits and fetches write one list of refs: wait for the other instead of failing.
  'reftable.lockTimeout=60000',
].flatMap((setting) => ['-c', setting]);

/** Faults that old projects really have and that put neither content nor names in doubt. */
const OLD_FAULTS = [
  'zeroPaddedFilemode', 'badFilemode', 'badDate', 'badDateOverflow', 'badTimezone', 'zeroPaddedDate', 'missingSpaceBeforeDate',
  'badEmail', 'badName', 'missingEmail', 'missingNameBeforeEmail', 'missingSpaceBeforeEmail', 'multipleAuthors', 'nulInCommit',
  'missingAuthor',
  // What a `.gitmodules` in some old commit says: we never use submodules.
  'gitmodulesBlob', 'gitmodulesLarge', 'gitmodulesMissing', 'gitmodulesName', 'gitmodulesParse', 'gitmodulesPath',
  'gitmodulesSymlink', 'gitmodulesUpdate', 'gitmodulesUrl',
];

const UPDATE = process.platform === 'darwin' ? "update Apple's command line tools, or install a newer git" : 'install a newer git';

const otherCase = (name: string) => name.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));

/** Whether the disk that has, or will have, `path` takes two cases of a name for one. Writes nothing. */
function ignoresCase(path: string): boolean {
  let at = path;
  while (!existsSync(at)) at = dirname(at);
  // A name inside the folder is on its disk; the folder's own name may be on the disk above a mount.
  const inside = readdirSync(at).map((name) => join(at, name));
  for (let above = at; above !== dirname(above); above = dirname(above)) inside.push(above);
  for (const found of inside) {
    const name = basename(found);
    if (otherCase(name) === name) continue;
    const other = lstatSync(join(dirname(found), otherCase(name)), { throwIfNoEntry: false });
    return other?.ino === lstatSync(found).ino;
  }
  return true;
}

/**
 * Refuses a git that is too old. Ref names are files by default, and a disk that does not tell `Release`
 * from `release` then takes one branch for the other: ours keeps them in tables (git 2.45), or needs a disk
 * that does tell them apart.
 */
async function refFormat(made: string): Promise<string[]> {
  const version = await ask('/', ['version']);
  const [, major, minor] = /(\d+)\.(\d+)/.exec(version) ?? [];
  const at = Number(major) * 1000 + Number(minor);
  // 2.40: `check-attr --source`.
  if (!(at >= 2040)) throw new Error(`${clean(version)} is too old, git 2.40 or newer is needed: ${UPDATE}`);
  const apart = !ignoresCase(made);
  const oneName = 'the disk of the data folder takes "Release" and "release" for one name';
  // A repository of ours that is there keeps its format: git does not change it.
  const tables = existsSync(join(made, 'reftable'));
  if (!tables && existsSync(join(made, 'refs/heads'))) {
    if (apart) return at >= 2045 ? ['--ref-format=files'] : [];
    throw new Error(`${oneName}, and ${made} keeps branch names as files: delete that folder, which loses the runs not yet published`);
  }
  if (at >= 2045) return ['--ref-format=reftable'];
  if (tables) throw new Error(`${clean(version)} cannot read ${made}, which a newer git made: ${UPDATE}`);
  if (apart) return [];
  throw new Error(`${oneName}, so git 2.45 or newer is needed: ${UPDATE}`);
}

async function exec(cwd: string, args: string[], signal?: AbortSignal, maxStdout?: number, more?: { env?: Record<string, string>; input?: string; ms?: number }) {
  assertThere(cwd, 'a folder that git needs');
  const command = ['git', '--no-pager', ...OFF, ...args];
  const timeout = AbortSignal.timeout(more?.ms ?? TIMEOUT_MS);
  const either = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return run(command, { cwd, env: { ...identity, ...more?.env }, input: more?.input, keepStdout: true, maxStdout, signal: either });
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

/** Said instead of what the system says when it cannot start git there. */
function assertThere(folder: string, what = "the project's folder"): void {
  if (!existsSync(folder)) throw new Error(`${what} is not there: ${folder}`);
}

/** A first question to the project: a failure says that git could not read it, not what it is. */
async function ask(project: string, args: string[]): Promise<string> {
  assertThere(project);
  const failed = (why: string) => new Error(`git could not read this folder: ${clean(why.trim())}`);
  const result = await exec(project, args).catch((error: unknown) => {
    throw failed(error instanceof Error ? error.message : String(error));
  });
  if (result.exitCode !== 0) throw failed(result.log);
  return result.stdout.replace(/\n$/, '');
}

/** Untrusted text for a message: one line, printable, short. */
const clean = (text: string): string => text.replace(/[^\x20-\x7e]/g, '?').slice(0, 200);

/** A folder's inode and time of creation. Not the device number, which changes for an external disk. */
function folderMark(folder: string): string {
  const { ino, birthtimeNs } = statSync(folder, { bigint: true });
  return `${ino}:${birthtimeNs}`;
}

/** What tells the project's git folder apart from a copy, a clone or another one at the same path; null: there is none. */
export async function projectMark(project: string): Promise<string | null> {
  try {
    return folderMark(await ask(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  } catch {
    return null;
  }
}

/**
 * Whether the project's folder is there and, for a run that noted it, still the one it started from. Throws
 * where that cannot be told: something that may be it is there, and git cannot read it.
 */
export async function sameProject(project: string, mark: string | null | undefined): Promise<boolean> {
  if (!statSync(project, { throwIfNoEntry: false })?.isDirectory()) return false;
  const now = await projectMark(project);
  if (now !== null) return !mark || now === mark;
  // Neither a `.git` nor the `HEAD` of a bare repository: not a repository at all.
  if (!['.git', 'HEAD'].some((name) => statSync(join(project, name), { throwIfNoEntry: false }))) return false;
  throw new Error(`git cannot read the project's folder: ${project}`);
}

export async function assertSameProject(project: string, mark: string | null | undefined): Promise<void> {
  if (await sameProject(project, mark).catch(() => false)) return;
  throw new Error(
    "the project's folder is not there, or is not the one this run started from (a copy, a clone or a restored backup counts as another): " +
      `put the original folder back at ${project} and press Retry, or open the project at its new place and start a new run`,
  );
}

/**
 * Whether the project's branch is at the commit, or with `ahead` has it under later ones: it was published. "No"
 * only where git says so cleanly; every failure throws.
 */
export async function hasPublished(project: string, branch: string, sha: string, ahead: boolean): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  const said = async (args: string[]) => {
    const result = await exec(project, args);
    if (result.exitCode === 0 || result.exitCode === 1) return { found: result.exitCode === 0, out: result.stdout.trim() };
    throw new Error(`git could not look for ${branch} in the project: ${result.log.trim() || 'it did not finish'}`);
  };
  const at = await said(['rev-parse', '-q', '--verify', ref]);
  if (at.found) return at.out === sha || (ahead && (await said(['merge-base', '--is-ancestor', sha, at.out])).found);
  // git says the same of a branch it cannot read. So: no file of that name, and the branches can be read at all.
  const common = await ask(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (statSync(join(common, ref), { throwIfNoEntry: false }) || !(await ask(project, ['for-each-ref', '--count=1']))) {
    throw new Error(`git could not look for ${branch} in the project: its branches cannot be read`);
  }
  return false;
}

/**
 * The factory's own repository for one project. All copies, run branches, diffs and commits live in it, so
 * that no setting of the project is ever read while working on them. Every object in it arrived by a fetch
 * or by our own git, so it is named by what it holds.
 */
export interface Repo {
  /** The top folder of the user's project. Only `rev-parse`, `upload-pack` and, at publishing, `update-ref` run there. */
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

const realOrNothing = (path: string): string | undefined => {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
};

/**
 * Publishing writes into the project's git folder, so the project must not name another repository's: a
 * `.git` file is accepted only as git makes it for a linked worktree or a submodule.
 */
async function assertOwnGitFolder(project: string): Promise<void> {
  assertThere(project);
  const dot = lstatSync(join(project, '.git'), { throwIfNoEntry: false });
  const gitDir = realpathSync.native(await ask(project, ['rev-parse', '--absolute-git-dir']));
  const here = realpathSync.native(project);
  const redirected = existsSync(join(gitDir, 'commondir'));
  // No `.git`: the project is a bare repository.
  if ((!dot || dot.isDirectory()) && !redirected) return;
  if (dot?.isFile()) {
    if (redirected) {
      const back = readFileSync(join(gitDir, 'gitdir'), 'utf8').replace(/\n$/, '');
      const common = realpathSync.native(await ask(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
      if (dirname(gitDir) === join(common, 'worktrees') && realOrNothing(resolve(gitDir, back)) === join(here, '.git')) return;
    } else {
      for (let above = dirname(here); above !== dirname(above); above = dirname(above)) {
        if (gitDir.startsWith(join(above, '.git', 'modules') + sep)) return;
      }
    }
  }
  throw new Error(`the project's .git leads to a git folder that is not its own: ${gitDir}`);
}

/** Whether there is a link, or something else than folders and files, where git-lfs would keep files. */
function hasLinks(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat || stat.isFile()) return false;
  return !stat.isDirectory() || readdirSync(path).some((name) => hasLinks(join(path, name)));
}

/** The project's own `info/attributes` and `info/exclude`, so that the copies ignore and filter what it does. */
function infoFiles(common: string): string[] {
  return ['attributes', 'exclude'].filter((name) => {
    const from = join(common, 'info', name);
    const stat = lstatSync(from, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!lstatSync(dirname(from)).isDirectory() || !stat.isFile() || stat.size > 1_000_000) {
      throw new Error(`the project's info/${name} must be a plain file of at most 1 MB`);
    }
    return true;
  });
}

/** The project's settings of these names, with where each comes from. */
async function settingsIn(project: string, names: string, signal?: AbortSignal) {
  const listed = await exec(project, ['config', '--show-scope', '-z', '--get-regexp', names], signal);
  // 1: there is none. Anything else than a whole list could hide one.
  if (listed.exitCode !== 0 && listed.exitCode !== 1) {
    throw new Error(`git could not read this folder: its settings cannot be read (${clean(listed.log.trim())})`);
  }
  // Pairs of scope and "name\nvalue".
  const fields = listed.stdout.split('\0');
  const settings = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [key = '', ...value] = fields[i + 1]!.split('\n');
    const scope = fields[i]!;
    settings.push({ scope, key, value: value.join('\n'), theirs: scope === 'local' || scope === 'worktree' });
  }
  return settings;
}

/**
 * The project's settings do not count in the copies. Where the project may keep a secret encrypted with
 * them, the copies would store it as it is.
 */
async function assertNoOwnFilters(project: string): Promise<void> {
  const settings = await settingsIn(project, '^(core\\.attributesfile|filter\\..*\\.(clean|process))$');
  for (const { key, theirs } of settings) {
    if (!theirs) continue;
    const last = (mine: boolean) => settings.findLast((s) => s.key === key && s.theirs === mine)?.value;
    if (last(true) === last(false)) continue;
    if (key === 'core.attributesfile') {
      throw new Error('the project sets core.attributesFile for itself, which the factory does not read: put its rules into .git/info/attributes');
    }
    const name = key.slice('filter.'.length, key.lastIndexOf('.'));
    const userHasIt = settings.some((s) => !s.theirs && s.key.startsWith(`filter.${name}.`));
    // git answers "set" and the like also for an attribute without a filter, so these cannot be told apart.
    if (userHasIt || ['set', 'unset', 'unspecified'].includes(name)) {
      throw new Error(
        `the project's settings give the filter "${clean(name)}" another command than your own settings do, so files would be stored ` +
          `differently: make them the same, or remove ${clean(key)} from the project`,
      );
    }
  }
}

/** What a git of ours that was killed leaves behind, and what every later one would stop at. */
function removeLocks(git: string): void {
  for (const folder of ['', 'reftable', 'refs']) {
    if (!existsSync(join(git, folder))) continue;
    for (const name of readdirSync(join(git, folder), { recursive: folder === 'refs', encoding: 'utf8' })) {
      if (name.endsWith('.lock')) rmSync(join(git, folder, name), { force: true });
    }
  }
}

/** All that is refused about the project and this git, and what our repository for it is made from. */
async function examine(project: string, dataDir: string) {
  await assertOwnGitFolder(project);
  const name = createHash('sha256').update(realpathSync.native(project)).digest('hex').slice(0, 16);
  const made = join(resolve(dataDir), 'git', `${name}.git`);
  // First: an old git may not know what is asked below.
  const refs = await refFormat(made);
  if (await tip(project, [], 'refs/heads/factory')) {
    throw new Error('the project has a branch called "factory", so no branch factory/<run> can be made in it: rename it');
  }
  await assertNoOwnFilters(project);
  const common = await ask(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const format = await ask(project, ['rev-parse', '--show-object-format']);
  return { repo: { project, common, git: made }, format, refs, info: infoFiles(common) };
}

/**
 * Throws what `openRepo` would refuse, in the same sentences, and writes nothing. `dataDir` need not exist
 * yet. For whoever lets a person choose a project.
 */
export async function checkProject(project: string, dataDir: string): Promise<void> {
  await examine(project, dataDir);
}

/**
 * Makes our repository for the project, or writes its settings anew. Branches and commits in it stay.
 * Only for the one factory of this data folder, before it runs git in it: whoever calls holds the store,
 * whose lock allows no second one, and the watchdog has ended the git of one that died. So a lock file in
 * it is nobody's.
 */
export async function openRepo(project: string, dataDir: string): Promise<Repo> {
  const { repo, format, refs, info } = await examine(project, dataDir);
  mkdirSync(repo.git, { recursive: true });
  removeLocks(repo.git);
  // Without these `init` starts them over.
  for (const made of ['config', 'HEAD', 'info', 'objects/info/alternates']) rmSync(join(repo.git, made), { recursive: true, force: true });
  await must(repo.git, ['init', '-q', '--bare', '--template=', `--object-format=${format}`, ...refs, repo.git]);
  mkdirSync(join(repo.git, 'info'));
  for (const name of info) copyFileSync(join(repo.common, 'info', name), join(repo.git, 'info', name));
  // git-lfs finds the large files the project has, and asks no address for more, whatever `.lfsconfig` says.
  const large = join(repo.common, 'lfs');
  if (!hasLinks(large)) await must(repo.git, ours(repo, 'config', 'lfs.storage', large));
  await must(repo.git, ours(repo, 'config', 'lfs.url', 'none://the-factory-fetches-nothing'));
  return repo;
}

const hasCommit = async (repo: Repo, sha: string) => (await exec(repo.git, ours(repo, 'cat-file', '-e', `${sha}^{commit}`))).exitCode === 0;

/** git names every object it receives by what it holds, and checks that nothing is missing. */
async function fetchFrom(repo: Repo, args: string[], signal?: AbortSignal): Promise<void> {
  const checked = ['-c', 'fetch.fsckObjects=true', ...OLD_FAULTS.flatMap((fault) => ['-c', `fetch.fsck.${fault}=ignore`])];
  assertThere(repo.project);
  // git hands none of our settings to the program that reads the project, and its graph file may lie too.
  const upload = '--upload-pack=git -c core.commitGraph=false upload-pack';
  const command = ['fetch', '-q', upload, '--no-write-fetch-head', '--no-recurse-submodules', '--update-shallow', ...args];
  const env = {
    // The one command that may use an address, and only a path on this computer.
    GIT_ALLOW_PROTOCOL: 'file',
    // The path means itself: a shorter `url.*.insteadOf` of the user's must not send it elsewhere.
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${repo.project}.insteadOf`,
    GIT_CONFIG_VALUE_0: repo.project,
  };
  const result = await exec(repo.git, [...checked, ...ours(repo, ...command)], signal, undefined, { env, ms: FETCH_TIMEOUT_MS });
  if (result.exitCode !== 0) {
    const reason = result.log.split('\n').find((said) => /^(remote: )?(error|fatal):/.test(said)) ?? 'git gave none';
    throw new Error(`git fetch from the project failed, so nothing was taken over. git's reason: ${clean(reason.trim())}\n${result.log.trim()}`);
  }
}

/** One fetch at a time. Cancel ends a running one, and one that still waits for its turn. */
function fetching<T>(repo: Repo, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  let begun = false;
  const turn = inTurn(`${repo.git} fetch`, () => {
    signal?.throwIfAborted();
    begun = true;
    return work();
  });
  return new Promise((resolve, reject) => {
    const give = () => void (begun || reject(signal!.reason));
    signal?.addEventListener('abort', give, { once: true });
    turn.then(resolve, reject).finally(() => signal?.removeEventListener('abort', give));
  });
}

/** The project's branches, tags and remotes into ours, under the same names. */
async function fetchAll(repo: Repo, signal?: AbortSignal): Promise<void> {
  // Our own run branches are not the project's to change or to remove.
  const own = ['^refs/heads/factory', '^refs/heads/factory/*'];
  const same = ['heads', 'tags', 'remotes'].map((kind) => `+refs/${kind}/*:refs/${kind}/*`);
  await fetchFrom(repo, ['--prune', repo.project, ...same, ...own], signal);
}

/** The commit a new run starts from: the base branch as it is in our repository after a fetch. */
export function takeBase(repo: Repo, baseBranch: string, signal?: AbortSignal): Promise<string> {
  return fetching(repo, signal, async () => {
    await fetchAll(repo, signal);
    const base = await tip(repo.git, ours(repo), `refs/heads/${baseBranch}`);
    if (!base) throw new Error(`the fetch brought no branch "${baseBranch}" from the project`);
    return base;
  });
}

/**
 * Brings what a run works on into our repository: for a run without a commit what the project has now, and
 * for a run whose branch we do not have, that branch too.
 */
export function takeIn(
  repo: Repo,
  { branch, baseSha, headSha }: { branch: string; baseSha: string; headSha: string | null },
  signal?: AbortSignal,
): Promise<void> {
  const ref = `refs/heads/${branch}`;
  return fetching(repo, signal, async () => {
    if (headSha && (await tip(repo.git, ours(repo), ref)) && (await hasCommit(repo, headSha))) return;
    try {
      await fetchAll(repo, signal);
      // A run from before the factory had a repository of its own has its branch in the project.
      if (headSha && !(await tip(repo.git, ours(repo), ref)) && (await tip(repo.project, [], ref))) {
        await fetchFrom(repo, [repo.project, `${ref}:${ref}`], signal);
      }
    } catch (error) {
      const packs = join(repo.common, 'objects/pack');
      if (!(error instanceof Error) || !existsSync(packs) || !readdirSync(packs).some((name) => name.endsWith('.promisor'))) throw error;
      throw new Error(
        'the project is a partial clone and lacks files, and the factory downloads nothing. ' +
          'Only if you trust this project and its address, fetch them once yourself: ' +
          `git -c core.hooksPath=/dev/null -C '${repo.project.replaceAll("'", "'\\''")}' fetch --refetch --no-filter\n${error.message}`,
      );
    }
    if (!(await hasCommit(repo, baseSha))) {
      throw new Error(
        `the fetch did not bring the run's base commit ${baseSha}: the project has it in no branch or tag any more, ` +
          'or its settings hide that branch (transfer.hideRefs, uploadpack.hideRefs)',
      );
    }
  });
}

/** Whether git ignores the folder `path` in the copy `at`, by the rules of what the copy holds. */
export async function ignored(repo: Repo, at: string, path: string, signal?: AbortSignal): Promise<boolean> {
  const result = await exec(at, [...inWorktree(repo, at), 'check-ignore', '-q', '--', `${path.replace(/\/$/, '')}/`], signal);
  if (result.exitCode !== 0 && result.exitCode !== 1) throw new Error(`git check-ignore failed: ${result.log.trim()}`);
  return result.exitCode === 0;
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
 * A file that the project says goes through a filter, which our git does not have, would be stored as it
 * is: a secret that git-crypt keeps in the project would be published in clear. The base's attributes count
 * too, so that a build cannot take the rule away.
 */
async function assertKnownFilters(repo: Repo, path: string, at: string[], baseSha: string, signal?: AbortSignal): Promise<void> {
  const listed = ['diff', '--no-ext-diff', '--no-textconv', '--cached', '--name-only', '-z', '--no-renames', '--diff-filter=d', baseSha, '--'];
  const changed = await must(path, [...at, ...listed], signal);
  if (!changed) return;
  for (const source of [[], [`--source=${baseSha}`]]) {
    const result = await exec(path, [...at, 'check-attr', '-z', '--stdin', ...source, 'filter'], signal, undefined, { input: changed });
    if (result.exitCode !== 0) throw new Error(`git check-attr failed: ${result.log.trim()}`);
    // Triples of path, attribute and value.
    const fields = result.stdout.split('\0');
    for (let i = 0; i + 2 < fields.length; i += 3) {
      const filter = fields[i + 2]!;
      if (['unspecified', 'unset', 'set'].includes(filter)) continue;
      const known = await exec(repo.git, ours(repo, 'config', '--get-regexp', `^filter\\.${filter.replace(/\W/g, '\\$&')}\\.(clean|process)$`), signal);
      if (known.exitCode === 0) continue;
      throw new Error(
        `the build changed ${clean(fields[i]!)}, which the project sends through the filter "${clean(filter)}": ` +
          'set that filter up in your own git settings, or the file would be stored as it is',
      );
    }
  }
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
  await assertKnownFilters(repo, path, at, baseSha, signal);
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
    // A check can leave behind folders without write permission, and on macOS file flags and ACLs.
    if (process.platform === 'darwin') {
      await run(['/usr/bin/chflags', '-R', '-P', '0', path], { cwd: '/' });
      await run(['/bin/chmod', '-R', '-P', '-N', path], { cwd: '/' });
      await run(['/bin/chmod', '-R', '-P', 'u+rwX', path], { cwd: '/' });
    } else await run(['/bin/chmod', '-R', 'u+rwX', path], { cwd: '/' }); // follows no link inside it
    // Not `rm` of node, which cannot delete folders nested deeper than the longest path. This follows no link either.
    const { exitCode, log } = await run(['/bin/rm', '-rf', path], { cwd: '/' });
    if (exitCode !== 0) throw new Error(`cannot delete ${path}: ${log.trim().slice(0, 500)}`);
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
  const path = join(runFolder, randomUUID());
  let target: string[];
  if ('sha' in at) {
    target = ['--detach', path, at.sha];
  } else {
    const known = await tip(repo.git, ours(repo), `refs/heads/${at.branch}`, signal);
    // -f: an earlier copy that could not be deleted may still hold the branch.
    target = known ? ['-f', path, at.branch] : ['-b', at.branch, path, at.baseSha];
  }
  await inTurn(repo.git, () => must(repo.git, ours(repo, 'worktree', 'add', '-q', ...target), signal));
  if ('branch' in at) {
    // A tool that writes files only cannot then fill a submodule's folder with a repository of its own.
    const inside = realpathSync.native(path) + sep;
    for (const submodule of await submodules(path, inWorktree(repo, path), signal)) {
      const folder = join(path, submodule);
      // The names can lead through a link, out of the copy.
      if (lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() && realpathSync.native(folder).startsWith(inside)) {
        chmodSync(folder, 0o555);
      }
    }
  }
  return path;
}

/**
 * Newer git runs hooks named in settings, which `core.hooksPath` does not stop. One of the project's that
 * would run when we create the branch is refused.
 */
async function assertNoRefHook(project: string, signal?: AbortSignal): Promise<void> {
  const settings = (await settingsIn(project, '^hook\\..*\\.(command|event)$', signal)).map((s) => ({ ...s, hook: s.key.slice(0, s.key.lastIndexOf('.')) }));
  const onRefs = new Set(settings.filter((s) => s.key.endsWith('.event') && s.value === 'reference-transaction').map((s) => s.hook));
  const found = settings.find((s) => onRefs.has(s.hook) && s.scope !== 'system' && s.scope !== 'global');
  if (found) {
    throw new Error(
      `the project's git settings have a hook that would run when the branch is created ("${clean(found.key)}"). ` +
        'Remove it from the project, then publish again.',
    );
  }
}

/** Where publishing writes, a link would lead it out of the project. */
function assertNoLinks(common: string, ref: string): void {
  // With reftable the refs are in `reftable/`, and `refs/heads` is a plain file that says so.
  const tables = existsSync(join(common, 'reftable'));
  const folders = ['objects', 'objects/pack', 'refs', 'reftable'];
  const files = tables ? ['refs/heads'] : [ref, `logs/${ref}`];
  if (!tables) folders.push('refs/heads', dirname(ref), 'logs', 'logs/refs', 'logs/refs/heads', `logs/${dirname(ref)}`);
  for (const [names, is] of [[folders, 'isDirectory'], [files, 'isFile']] as const) {
    for (const name of names) {
      const stat = lstatSync(join(common, name), { throwIfNoEntry: false });
      if (stat && !stat[is]()) throw new Error(`nothing is published: ${join(common, name)} in the project is a link, or not what git makes there`);
    }
  }
}

/**
 * Brings the approved commit into the project, as the branch `branch`. The new objects go in with our
 * settings, not the project's; only the branch is made by git in the project.
 */
export async function publish(
  repo: Repo,
  { branch, baseSha, sha, project, writing }: { branch: string; baseSha: string; sha: string; project?: string | null; writing?: () => void },
  signal?: AbortSignal,
): Promise<void> {
  const ref = `refs/heads/${branch}`;
  if ((await tip(repo.git, ours(repo), ref, signal)) !== sha) throw new Error(`${branch} no longer points at the approved commit`);
  if (!(await tip(repo.project, [], baseSha, signal))) {
    throw new Error(`the project no longer has the commit this run started from (${baseSha}), so nothing is published: bring that commit back and press Retry, or start a new run`);
  }
  await assertOwnGitFolder(repo.project);
  // Asked now: the git folder of a linked worktree can have moved since the start, and another be where it was.
  const common = await ask(repo.project, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  assertNoLinks(common, ref);
  await assertNoRefHook(repo.project, signal);
  // When the first fails, the pack is cut short and the second refuses it.
  const script =
    'git --git-dir="$1" pack-objects --revs --stdout -q --thin |\n' +
    `GIT_OBJECT_DIRECTORY="$2" git --git-dir="$1" index-pack --stdin --fix-thin --strict=${OLD_FAULTS.map((fault) => `${fault}=ignore`)}`;
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const moved = await run(['/bin/sh', '-c', script, 'sh', repo.git, join(common, 'objects')], {
    cwd: repo.git,
    env: identity,
    input: `${sha}\n^${baseSha}\n`,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  // Before the branch: nothing is published into another repository than the run started from. A folder
  // swapped meanwhile is also why, more likely than what git says of it.
  await assertSameProject(repo.project, project);
  if (moved.exitCode !== 0) throw new Error(`could not copy the commit into the project: ${moved.log.trim()}`);
  const there = await tip(repo.project, [], ref, signal);
  if (there === sha) return;
  if (there) {
    throw new Error(`the project already has a branch ${branch} that is not the approved commit, so nothing is published: rename or delete that branch, then press Retry`);
  }
  // Noted right before the one step that publishes: until here, a branch of that name is not our doing.
  writing?.();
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
