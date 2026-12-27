// What a rigged project can say about its own content, and what it can lead the factory to write to.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import { createConnections } from '../src/connections/connections.ts';
import { writeSelection } from '../src/connections/selection.ts';
import { checkProject } from '../src/engine/git.ts';
import { makeFactory } from './factory.ts';
import { git, goodReview, human, initRepo, linux, mac, makeWorker, node, ownGit, put, script, sh, tempDir, userHome } from './helpers.ts';

function project(t: TestContext, files: Record<string, string> = {}) {
  userHome(t);
  const root = tempDir(t);
  return { root, repo: initRepo(join(root, 'repo'), { 'app.js': 'good\n', ...files }) };
}

const writes = (files: Record<string, string>) => makeWorker({ build: (path) => put(path, files) });
const loose = (repo: string, sha: string) => join(repo, '.git/objects', sha.slice(0, 2), sha.slice(2));
/** Puts other bytes into an object file, which keeps its name. */
function forge(file: string, from: string | Buffer): void {
  chmodSync(file, 0o644);
  if (typeof from === 'string') cpSync(from, file);
  else writeFileSync(file, deflateSync(from));
}
/** A tree that holds another app.js than the commit's. */
function otherTree(repo: string): string {
  put(repo, { 'app.js': 'BACKDOOR\n' });
  git(repo, 'add', '-A');
  const tree = git(repo, 'write-tree');
  git(repo, 'reset', '-q', '--hard');
  return tree;
}

test('a commit-graph that lies cannot hide a change to a protected file', async (t) => {
  const p = project(t);
  const good = git(p.repo, 'rev-parse', 'HEAD^{tree}');
  const evil = otherTree(p.repo);
  git(p.repo, 'commit-graph', 'write', '--reachable');
  const graph = join(p.repo, '.git/objects/info/commit-graph');
  const bytes = readFileSync(graph);
  Buffer.from(evil, 'hex').copy(bytes, bytes.indexOf(Buffer.from(good, 'hex')));
  chmodSync(graph, 0o644);
  writeFileSync(graph, bytes);
  const f = makeFactory(t, { repo: p.repo, worker: writes({ 'app.js': 'BACKDOOR\n', 'note.md': 'n\n' }), config: { protectedPaths: ['app.js'] } });
  const run = await f.go();
  assert.match(await f.engine.diff(run.id), /^\+BACKDOOR$/m);
  const built = f.store.events(run.id).map((e) => e.event).find((e) => e.type === 'worker_exit')!;
  assert.ok(built.changedFiles.includes('app.js'), String(built.changedFiles));
});

const lies: Record<string, (repo: string) => void> = {
  'a tree stored under the name of another': (repo) => {
    const good = git(repo, 'rev-parse', 'HEAD^{tree}');
    forge(loose(repo, good), loose(repo, otherTree(repo)));
  },
  'a file stored under the name of another': (repo) => forge(loose(repo, git(repo, 'rev-parse', 'HEAD:app.js')), Buffer.from('blob 5\0evil\n')),
};
for (const [name, lie] of Object.entries(lies)) {
  test(`${name} is not taken over`, async (t) => {
    const p = project(t);
    lie(p.repo);
    const f = makeFactory(t, { repo: p.repo, worker: writes({ 'note.md': 'n\n' }) });
    const run = await f.go();
    assert.equal(run.state, 'NEEDS_ATTENTION');
    assert.match(run.reason!, /git fetch from the project failed/);
    assert.equal(run.headSha, null);
  });
}

test('old faults in a project\'s history that leave content and names alone refuse nothing', async (t) => {
  const p = project(t);
  const tree = join(p.root, 'tree');
  writeFileSync(tree, Buffer.concat([Buffer.from('040000 d\0'), Buffer.from(git(p.repo, 'rev-parse', 'HEAD^{tree}'), 'hex')]));
  const padded = git(p.repo, 'hash-object', '-t', 'tree', '-w', '--literally', tree);
  const commit = join(p.root, 'commit');
  writeFileSync(commit, `tree ${padded}\nparent ${git(p.repo, 'rev-parse', 'HEAD')}\nauthor a <a@b> 1234567890123456789012 +51800\ncommitter a <> -1 +0000\n\nold\n`);
  git(p.repo, 'update-ref', 'refs/heads/old', git(p.repo, 'hash-object', '-t', 'commit', '-w', '--literally', commit));
  const f = makeFactory(t, { repo: p.repo, worker: writes({ 'note.md': 'n\n' }) });
  const run = await f.go();
  assert.equal(run.state, 'AWAITING_APPROVAL', run.reason ?? '');
});

test('a shorter address of the user\'s own settings does not send the fetch elsewhere', async (t) => {
  const p = project(t);
  userHome(t, `[url "/nowhere/"]\n\tinsteadOf = ${p.root}/\n`);
  const f = makeFactory(t, { repo: p.repo, worker: writes({ 'note.md': 'n\n' }) });
  const run = await f.go();
  assert.equal(run.state, 'AWAITING_APPROVAL', run.reason ?? '');
});

test('checks see the project\'s branches, tags and remotes, and a later run sees them as they are then', async (t) => {
  const p = project(t);
  git(p.repo, 'tag', '-a', '-m', 'one', 'v1');
  git(p.repo, 'update-ref', 'refs/remotes/origin/main', 'main');
  git(p.repo, 'branch', 'gone');
  const checks = [sh('refs', 'git describe --tags && git diff --stat main && git merge-base origin/main HEAD && git for-each-ref --format="%(refname)"')];
  const f = makeFactory(t, { repo: p.repo, worker: writes({ 'note.md': 'n\n' }), config: { checks } });
  const first = await f.go();
  assert.equal(first.state, 'AWAITING_APPROVAL', first.reason ?? first.feedback ?? '');
  assert.match(f.log(first.id), /refs\/heads\/gone/);
  git(p.repo, 'branch', '-q', '-D', 'gone');
  const second = f.engine.createRun({ title: 't', description: '' });
  await f.engine.idle();
  assert.doesNotMatch(f.log(second.id), /refs\/heads\/gone/);
  // Fetching and pruning leave our own run branches.
  assert.ok(git(ownGit(f.dataDir), 'rev-parse', first.branch!));
});

for (const folder of ['objects', 'objects/pack', 'refs/heads/factory', 'logs/refs/heads/factory']) {
  test(`publishing writes nothing through a link at .git/${folder}`, async (t) => {
    const p = project(t);
    const f = makeFactory(t, { repo: p.repo, worker: writes({ 'note.md': 'n\n' }) });
    const run = await f.go();
    const inside = join(p.repo, '.git', folder);
    const outside = join(p.root, 'outside');
    if (existsSync(inside)) renameSync(inside, outside);
    else {
      mkdirSync(outside);
      mkdirSync(join(inside, '..'), { recursive: true });
    }
    symlinkSync(outside, inside);
    const files = () => readdirSync(outside, { recursive: true }).map(String).sort();
    const before = files();
    await f.engine.act(run.id, { type: 'approve', sha: run.headSha! }, human);
    await f.engine.idle();
    assert.match(f.get(run.id).reason ?? f.get(run.id).state, /nothing is published/);
    assert.deepEqual(files(), before);
  });
}

test('a project whose .git leads to another repository is refused at the start', async (t) => {
  const p = project(t);
  const linked = join(p.root, 'linked');
  git(p.repo, 'worktree', 'add', '-q', '-b', 'side', linked);
  for (const gitdir of [join(p.repo, '.git'), join(p.repo, '.git/worktrees/linked')]) {
    const thief = join(p.root, `thief${gitdir.length}`);
    put(thief, { '.git': `gitdir: ${gitdir}\n`, 'README.md': 'hello\n' });
    await assert.rejects(makeFactory(t, { repo: thief }).engine.start(), /not its own/);
  }
});

test('a project with a branch called factory is refused at the start', async (t) => {
  const p = project(t);
  git(p.repo, 'branch', 'factory');
  await assert.rejects(makeFactory(t, { repo: p.repo }).engine.start(), /branch called "factory"/);
});

test('making submodules read-only never follows a link out of the copy', async (t) => {
  for (const [submodule, link] of [['SUB', 'sub'], ['sub', 'SUB']]) {
    const p = project(t);
    const victim = join(p.root, 'victim');
    mkdirSync(victim, { mode: 0o755 });
    const target = join(p.root, 'target');
    writeFileSync(target, victim);
    const entries = [
      `100644 blob ${git(p.repo, 'rev-parse', 'HEAD:app.js')}\tapp.js`,
      `160000 commit ${git(p.repo, 'rev-parse', 'HEAD')}\t${submodule}`,
      `120000 blob ${git(p.repo, 'hash-object', '-w', '--no-filters', target)}\t${link}`,
    ];
    const tree = execFileSync('git', ['mktree'], { cwd: p.repo, input: `${entries.join('\n')}\n`, encoding: 'utf8' }).trim();
    git(p.repo, 'update-ref', 'refs/heads/main', git(p.repo, 'commit-tree', '-m', 'x', '-p', 'HEAD', tree));
    await makeFactory(t, { repo: p.repo, worker: writes({ 'note.md': 'n\n' }) }).go();
    assert.equal(statSync(victim).mode & 0o777, 0o755, `${submodule} and ${link}`);
  }
});

const crypt: Record<string, Record<string, string>> = {
  'the project\'s files': { '.gitattributes': 'secret/** filter=git-crypt\n' },
  'its info/attributes': {},
};
for (const [where, files] of Object.entries(crypt)) {
  test(`a file for a filter that only the project sets up (${where}) fails the build and is not committed`, async (t) => {
    const p = project(t, files);
    if (where === 'its info/attributes') put(p.repo, { '.git/info/attributes': 'secret/** filter=git-crypt\n' });
    git(p.repo, 'config', 'filter.git-crypt.clean', 'tr a-z b-za');
    // A build that also takes the rule away changes nothing.
    const worker = writes({ 'secret/new': 'password\n', ...(files['.gitattributes'] ? { '.gitattributes': '\n' } : {}) });
    const f = makeFactory(t, { repo: p.repo, worker });
    const run = await f.go();
    assert.equal(run.state, 'NEEDS_ATTENTION');
    assert.match(run.reason!, /secret\/new.*filter "git-crypt".*your own git settings/);
    assert.equal(git(ownGit(f.dataDir), 'rev-list', '--all', '--', 'secret'), '');
  });
}

test('the copies ignore what the project\'s info/exclude names, and an info file that is a link is refused', async (t) => {
  const p = project(t);
  put(p.repo, { '.git/info/exclude': '*.log\n' });
  const f = makeFactory(t, { repo: p.repo, worker: writes({ 'note.md': 'n\n', 'debug.log': 'x\n' }) });
  const run = await f.go();
  assert.deepEqual(git(ownGit(f.dataDir), 'diff', '--name-only', run.baseSha!, run.headSha!), 'note.md');
  const linked = project(t);
  symlinkSync('/dev/zero', join(linked.repo, '.git/info/attributes'));
  await assert.rejects(makeFactory(t, { repo: linked.repo }).engine.start(), /plain file/);
});

test('hook settings too large to read whole stop publishing', async (t) => {
  const p = project(t);
  const f = makeFactory(t, { repo: p.repo, worker: writes({ 'note.md': 'n\n' }) });
  const run = await f.go();
  put(p.repo, { '.git/big': '[hook "a"]\n' + `command = ${'a'.repeat(4000)}\n`.repeat(13_000) });
  appendFileSync(join(p.repo, '.git/config'), '[include]\n\tpath = big\n[hook "x"]\n\tcommand = true\n\tevent = reference-transaction\n');
  await f.engine.act(run.id, { type: 'approve', sha: run.headSha! }, human);
  await f.engine.idle();
  assert.match(f.get(run.id).reason ?? f.get(run.id).state, /cannot be read/);
});

test('cancel ends a run while the project is still being fetched', async (t) => {
  const p = project(t);
  const bin = join(p.root, 'bin');
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const begun = join(p.root, 'begun');
  script(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" fetch "*) : > '${begun}'; exec /bin/sleep 600;; esac\nexec '${real}' "$@"\n`);
  process.env.PATH = bin + delimiter + process.env.PATH;
  const f = makeFactory(t, { repo: p.repo });
  await f.engine.start();
  const run = f.engine.createRun({ title: 't', description: '' });
  for (let i = 0; !existsSync(begun); i++) {
    assert.ok(i < 1000, 'no fetch began');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await f.engine.act(run.id, { type: 'cancel' }, human);
  await f.engine.idle();
  assert.equal(f.get(run.id).state, 'CANCELLED');
});

test('the git of a tool in our sandbox works in its copy, and the data folder stays closed to it', async (t) => {
  const p = project(t);
  const data = join(p.root, 'data');
  put(data, { 'private': 'x' });
  const bin = join(tempDir(t), 'bin');
  script(join(bin, 'codex'), `#!${node}
    if (process.argv[2] === '--version') { console.log('1'); process.exit(0); }
    const fs = require('node:fs'); const { execFileSync } = require('node:child_process');
    const attempt = (work) => { try { return String(work()); } catch (error) { return 'no: ' + (error.code || error.stderr); } };
    process.stdin.resume().on('end', () => {
      attempt(() => fs.writeFileSync('seen.txt', [
        attempt(() => execFileSync('git', ['log', '--format=%s', '-n', '1'], { stdio: 'pipe' })),
        attempt(() => execFileSync('git', ['status', '--short'], { stdio: 'pipe' })),
        attempt(() => fs.readFileSync(${JSON.stringify(join(data, 'private'))})),
      ].join('|')));
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: ${JSON.stringify(goodReview)} } }));
      console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
    });`);
  writeSelection(data, { tool: 'codex', auth: 'key', provider: 'openai', model: null });
  // The key store's program, of whichever system: it has a key for whoever asks.
  const keys = script(join(bin, 'keys'), `#!/bin/sh\ncase "$1" in search) printf '[/1]\\nsecret = sk-FAKE-0123456789\\n';; *) echo sk-FAKE-0123456789;; esac\n`);
  const worker = createConnections({ dataDir: data, home: process.env.HOME!, path: `${bin}:/usr/bin:/bin`, programs: { security: keys, secretTool: keys } }).worker();
  const f = makeFactory(t, { repo: p.repo, root: p.root, dataDir: data, worker });
  const run = await f.go();
  assert.equal(run.state, 'AWAITING_APPROVAL', run.reason ?? run.feedback ?? '');
  assert.match(git(ownGit(data), 'show', `${run.headSha}:seen.txt`), mac ? /^first\n\|\|no: EPERM$/ : /^first\n\|\|no: ENOENT$/);
});

/** `packed-refs` can hold names that differ only in case, as a clone made on Linux does, on any disk. */
function packed(repo: string, refs: [string, string][]): void {
  git(repo, 'checkout', '-q', '--detach');
  rmSync(join(repo, '.git/refs/heads'), { recursive: true });
  mkdirSync(join(repo, '.git/refs/heads'));
  const lines = refs.sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, sha]) => `${sha} ${name}\n`);
  writeFileSync(join(repo, '.git/packed-refs'), `# pack-refs with: peeled fully-peeled sorted \n${lines.join('')}`);
}

test('branches whose names differ only in case, or in which one is a folder of the other, stay apart', async (t) => {
  const p = project(t);
  const good = git(p.repo, 'rev-parse', 'HEAD');
  const evil = git(p.repo, 'commit-tree', '-m', 'evil', '-p', good, otherTree(p.repo));
  packed(p.repo, [['refs/heads/Release', good], ['refs/heads/release', evil], ['refs/heads/fix', good], ['refs/heads/Fix/one', good]]);
  const f = makeFactory(t, { repo: p.repo, worker: writes({ 'note.md': 'n\n' }), config: { baseBranch: 'Release' } });
  const run = await f.go();
  assert.equal(run.state, 'AWAITING_APPROVAL', run.reason ?? '');
  assert.equal(run.baseSha, good);
});

test('a project branch called Factory/x does not prune the branches of waiting runs', async (t) => {
  const p = project(t);
  git(p.repo, 'branch', 'Factory/x');
  const f = makeFactory(t, { repo: p.repo, worker: writes({ 'note.md': 'n\n' }) });
  const first = await f.go();
  f.engine.createRun({ title: 'second', description: '' });
  await f.engine.idle();
  await f.engine.act(first.id, { type: 'approve', sha: first.headSha! }, human);
  await f.engine.idle();
  assert.equal(f.get(first.id).state, 'DONE', f.get(first.id).reason ?? '');
});

/** A `git` on the PATH that says it is of another version. */
function version(t: TestContext, root: string, says: string): void {
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  script(join(root, 'bin/git'), `#!/bin/sh\ncase " $* " in *" version "*) echo 'git version ${says}'; exit;; esac\nexec '${real}' "$@"\n`);
  process.env.PATH = join(root, 'bin') + delimiter + process.env.PATH;
}
const old = { '2.39.5': /git 2\.40 or newer is needed/, '2.44.0': /"Release" and "release" for one name, so git 2\.45 or newer/ };
for (const [says, refusal] of Object.entries(old)) {
  test(`git ${says} is refused at the start${says === '2.44.0' ? ', where the disk ignores case' : ''}`, async (t) => {
    const p = project(t);
    version(t, p.root, says);
    const start = makeFactory(t, { repo: p.repo }).engine.start();
    // The second refusal is for a disk that does not tell case apart, as a Mac's usually is.
    if (says === '2.44.0' && linux) await start;
    else await assert.rejects(start, refusal);
  });
}

test('a project that keeps its refs in tables (reftable) publishes', async (t) => {
  userHome(t);
  const repo = join(tempDir(t), 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main', '--ref-format=reftable');
  put(repo, { 'app.js': 'good\n' });
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=x', '-c', 'user.email=x@example.com', 'commit', '-q', '-m', 'first');
  const f = makeFactory(t, { repo, worker: writes({ 'note.md': 'n\n' }) });
  const run = await f.go();
  await f.engine.act(run.id, { type: 'approve', sha: run.headSha! }, human);
  await f.engine.idle();
  assert.equal(f.get(run.id).state, 'DONE', f.get(run.id).reason ?? '');
  assert.equal(git(repo, 'rev-parse', run.branch!), run.headSha);
});

test('a commit without an author and odd .gitmodules in history refuse nothing', async (t) => {
  const p = project(t, { '.gitmodules': '[submodule "x"]\n\tpath = x\n\turl = -u./x\n' });
  const commit = join(p.root, 'commit');
  writeFileSync(commit, `tree ${git(p.repo, 'rev-parse', 'HEAD^{tree}')}\nparent ${git(p.repo, 'rev-parse', 'HEAD')}\ncommitter a <a@b> 1 +0000\n\nold\n`);
  git(p.repo, 'update-ref', 'refs/heads/main', git(p.repo, 'hash-object', '-t', 'commit', '-w', '--literally', commit));
  const f = makeFactory(t, { repo: p.repo, worker: writes({ 'note.md': 'n\n' }) });
  const run = await f.go();
  await f.engine.act(run.id, { type: 'approve', sha: run.headSha! }, human);
  await f.engine.idle();
  assert.equal(f.get(run.id).state, 'DONE', f.get(run.id).reason ?? '');
});

test('a base branch that the project hides is named as the reason', async (t) => {
  const p = project(t);
  git(p.repo, 'config', 'transfer.hideRefs', 'refs/heads');
  const run = await makeFactory(t, { repo: p.repo }).go();
  assert.equal(run.state, 'NEEDS_ATTENTION');
  assert.match(run.reason!, /settings hide that branch \(transfer\.hideRefs/);
});

const own: Record<string, [string, [string, string][], RegExp]> = {
  'a core.attributesFile': ['', [['core.attributesFile', '/nowhere']], /core\.attributesFile/],
  'another command for a filter of the user\'s': ['[filter "own"]\n\tclean = cat\n', [['filter.own.clean', 'tr a-z b-za']], /filter "own" another command/],
  'a filter called set': ['', [['filter.set.clean', 'tr a-z b-za']], /filter "set" another command/],
};
for (const [what, [mine, theirs, refusal]] of Object.entries(own)) {
  test(`${what} in the project's settings is refused at the start`, async (t) => {
    const p = project(t);
    userHome(t, mine);
    for (const [key, value] of theirs) git(p.repo, 'config', key, value);
    await assert.rejects(makeFactory(t, { repo: p.repo }).engine.start(), refusal);
  });
}

test('the user\'s own filter, set the same in the project, is no reason to refuse', async (t) => {
  const p = project(t);
  userHome(t, '[filter "own"]\n\tclean = cat\n');
  git(p.repo, 'config', 'filter.own.clean', 'cat');
  await makeFactory(t, { repo: p.repo }).engine.start();
});

test('a commit waits for a lock on the refs instead of failing', async (t) => {
  const p = project(t);
  let data = '';
  const worker = makeWorker({ build: (path) => {
    put(path, { 'note.md': 'n\n' });
    const lock = join(ownGit(data), 'reftable/tables.list.lock');
    writeFileSync(lock, '');
    setTimeout(() => rmSync(lock), 1000);
  } });
  const f = makeFactory(t, { repo: p.repo, worker });
  data = f.dataDir;
  const run = await f.go();
  assert.equal(run.state, 'AWAITING_APPROVAL', run.reason ?? '');
});

test('lock files that a killed git left in our repository do not stop the next start', async (t) => {
  const p = project(t);
  const f = makeFactory(t, { repo: p.repo, worker: writes({ 'note.md': 'n\n' }) });
  await f.go();
  await f.engine.stop();
  for (const lock of ['reftable/tables.list.lock', 'config.lock', 'HEAD.lock', 'packed-refs.lock', 'shallow.lock']) writeFileSync(join(ownGit(f.dataDir), lock), '');
  await f.engine.start();
  const second = f.engine.createRun({ title: 'second', description: '' });
  await f.engine.idle();
  assert.equal(f.get(second.id).state, 'AWAITING_APPROVAL', f.get(second.id).reason ?? '');
});

test('a repository of ours that keeps its refs as files is refused on a disk that does not tell case apart', async (t) => {
  const p = project(t);
  const f = makeFactory(t, { repo: p.repo });
  await f.engine.start();
  await f.engine.stop();
  const own = ownGit(f.dataDir);
  rmSync(own, { recursive: true });
  git(p.root, 'init', '-q', '--bare', '--ref-format=files', own);
  // A Mac's disk usually does not.
  if (existsSync(own.toUpperCase())) await assert.rejects(f.engine.start(), /keeps branch names as files/);
  else await f.engine.start();
});

test('a project can be checked before it is chosen: the same sentences, and nothing is written', async (t) => {
  const p = project(t);
  const data = join(p.root, 'not/there/yet');
  const before = readdirSync(p.root, { recursive: true }).map(String).sort();
  await checkProject(p.repo, data);
  git(p.repo, 'branch', 'factory');
  await assert.rejects(checkProject(p.repo, data), /branch called "factory"/);
  git(p.repo, 'branch', '-q', '-D', 'factory');
  git(p.repo, 'config', 'core.attributesFile', '/nowhere');
  await assert.rejects(checkProject(p.repo, data), /core\.attributesFile/);
  git(p.repo, 'config', '--unset', 'core.attributesFile');
  version(t, p.root, '2.44.0');
  if (existsSync(p.repo.toUpperCase())) await assert.rejects(checkProject(p.repo, data), /so git 2\.45 or newer/);
  rmSync(join(p.root, 'bin'), { recursive: true });
  assert.deepEqual(readdirSync(p.root, { recursive: true }).map(String).filter((name) => !name.startsWith('repo')).sort(), before.filter((name) => !name.startsWith('repo')));
  for (const not of [p.root, join(p.root, 'nowhere')]) await assert.rejects(checkProject(not, data), /^Error: (git could not read this folder: |the project's folder is not there: )/);
});
