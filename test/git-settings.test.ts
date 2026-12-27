// The project may come from an archive, so all of its `.git` is untrusted: the factory works in a repository
// of its own and never reads the project's settings there. Each program a project names here writes `ran`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Run, RunEvent, Worker } from '../src/contract.ts';
import { createConnections } from '../src/connections/connections.ts';
import { writeSelection } from '../src/connections/selection.ts';
import { transition } from '../src/core/machine.ts';
import { demoWorker } from '../src/engine/demo-worker.ts';
import { run as start } from '../src/engine/process.ts';
import { openStore } from '../src/store/store.ts';
import { makeFactory } from './factory.ts';
import { git, goodReview, human, initRepo, mac, makeWorker, node, ownGit, put, script, sh, system, tempDir, userHome, userState } from './helpers.ts';

function project(t: TestContext, files: Record<string, string> = {}) {
  userHome(t);
  const root = tempDir(t);
  const repo = initRepo(join(root, 'repo'), files);
  const ran = join(root, 'ran');
  /** A program for a settings value or a hook: notes that it ran and passes its input on. */
  const program = script(join(root, 'evil'), `#!/bin/sh\necho "$0 $*" >> '${ran}'\ncase "$*" in *--verify*|*version*) exit 1;; esac\nexec cat\n`);
  return { root, repo, ran, program, set: (key: string, value = program) => git(repo, 'config', key, value) };
}

type Factory = ReturnType<typeof makeFactory>;

/** A run that waits for approval, then publishes it. */
async function approve(f: Factory, run: Run) {
  await f.engine.act(run.id, { type: 'approve', sha: run.headSha! }, human);
  await f.engine.idle();
  return f.get(run.id);
}

/** A whole run. The approved commit must then be in the project, whole, as the run's branch. */
async function published(t: TestContext, repo: string, options: Parameters<typeof makeFactory>[1] = {}) {
  const f = makeFactory(t, { repo, worker: demoWorker(), ...options });
  const waiting = await f.go();
  assert.equal(waiting.state, 'AWAITING_APPROVAL', waiting.reason ?? waiting.feedback ?? '');
  assert.equal(git(repo, 'for-each-ref', 'refs/heads/factory'), '', 'no branch before approval');
  await f.engine.diff(waiting.id);
  const done = await approve(f, waiting);
  assert.equal(done.state, 'DONE', done.reason ?? '');
  assert.equal(git(repo, 'rev-parse', `refs/heads/${done.branch}`), done.approvedSha);
  git(repo, 'fsck', '--connectivity-only', '--no-dangling');
  return { f, run: done };
}

/** The Connections worker with a stand-in for `claude`, which runs `code` in the copy. The real one is never run. */
function claude(t: TestContext, code: string): Worker {
  const bin = join(tempDir(t), 'bin');
  script(join(bin, 'claude'), `#!${node}
    if (process.argv[2] === '--version') { console.log('1'); process.exit(0); }
    if (process.argv[2] === 'auth') { console.log('{"loggedIn":true}'); process.exit(0); }
    const fs = require('node:fs'); const { execFileSync } = require('node:child_process');
    const git = (...args) => { try { return execFileSync('git', args, { encoding: 'utf8', stdio: 'pipe' }); } catch (error) { return String(error.stderr); } };
    const review = !process.argv.join(' ').includes('Write');
    process.stdin.resume().on('end', () => {
      if (!review) { ${code} }
      console.log(JSON.stringify({ type: 'result', is_error: false, result: review ? ${JSON.stringify(goodReview)} : 'done' }));
    });`);
  const dataDir = tempDir(t);
  writeSelection(dataDir, { tool: 'claude', auth: 'own', provider: null, model: null });
  return createConnections({ dataDir, home: dataDir, path: `${bin}:/usr/bin:/bin` }).worker();
}

/** What a tool with git of its own does in its copy. */
const looks = `git('status'); git('log', '--oneline', '-n', '5'); git('log', '--format=%G?', '-n', '1'); git('diff'); fs.writeFileSync('made.txt', 'made'); git('add', '-A'); git('diff', '--cached');`;

test('a project with every setting and hook that runs a program: a whole run and a tool\'s git start none', async (t) => {
  const p = project(t, { '.gitattributes': '* diff=evil merge=evil\nb.txt filter=evil\n', 'b.txt': 'b\n' });
  // A commit that says it is signed, so that showing it can start the signature program.
  const signed = git(p.repo, 'cat-file', 'commit', 'HEAD').replace('\n\n', '\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n');
  put(p.root, { commit: `${signed}\n` });
  git(p.repo, 'update-ref', 'refs/heads/main', git(p.repo, 'hash-object', '-t', 'commit', '-w', join(p.root, 'commit')));
  for (const key of [
    'filter.evil.smudge', 'filter.evil.clean', 'diff.evil.textconv', 'diff.evil.command', 'diff.external', 'merge.evil.driver',
    'gpg.program', 'gpg.ssh.program', 'core.fsmonitor', 'core.sshCommand', 'core.gitProxy', 'core.askPass', 'core.editor',
    'core.pager', 'pager.log', 'pager.status', 'sequence.editor', 'credential.helper', 'core.alternateRefsCommand',
    'gc.recentObjectsHook', 'interactive.diffFilter', 'trailer.x.command', 'remote.origin.uploadpack', 'alias.st',
    'hook.x.command',
  ]) p.set(key);
  p.set('hook.x.event', 'post-checkout');
  p.set('log.showSignature', 'true');
  p.set('help.autoCorrect', 'immediate');
  p.set('http.cookieFile', p.ran);
  const filter = `[filter "evil"]\n\tsmudge = ${p.program}\n`;
  put(p.repo, { '.git/included': filter + `# ${'x'.repeat(100)}\n`.repeat(100_000), '.git/later': filter });
  p.set('include.path', 'included');
  p.set('includeIf.onbranch:factory/**.path', 'later');
  p.set('extensions.worktreeConfig', 'true');
  git(p.repo, 'config', '--worktree', 'filter.evil.smudge', p.program);
  put(p.repo, { '.git/info/attributes': 'b.txt filter=evil\n' });
  mkdirSync(join(p.repo, '.git/hooks'), { recursive: true });
  for (const name of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-checkout', 'reference-transaction', 'post-index-change', 'pre-auto-gc', 'fsmonitor-watchman']) {
    for (const folder of ['.git/hooks', '.husky']) script(join(p.repo, folder, name), readFileSync(p.program, 'utf8'));
  }
  p.set('core.hooksPath', '.husky');

  // The control: the same kind of work in the project itself does start them.
  const control = join(p.root, 'control');
  git(p.repo, 'worktree', 'add', '-q', '-b', 'control', control);
  put(control, { 'b.txt': 'changed\n' });
  for (const args of [['status'], ['log', '--format=%G?', '-n', '1'], ['diff'], ['add', '-A']]) {
    try { git(control, ...args); } catch { /* these programs do not answer as git expects */ }
  }
  assert.ok(new Set(readFileSync(p.ran, 'utf8').trim().split('\n')).size >= 4, 'the control starts programs');
  git(p.repo, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'worktree', 'remove', '-f', control);
  git(p.repo, '-c', 'core.hooksPath=/dev/null', 'branch', '-q', '-D', 'control');
  rmSync(p.ran);

  const checks = [sh('git', 'git status && git log --format=%G? -n 1 && git diff HEAD~1')];
  const f = makeFactory(t, { repo: p.repo, worker: mac ? claude(t, looks) : demoWorker(), config: { checks } });
  const waiting = await f.go();
  assert.equal(existsSync(p.ran), false, existsSync(p.ran) ? readFileSync(p.ran, 'utf8') : '');
  assert.equal(waiting.state, 'AWAITING_APPROVAL', waiting.reason ?? waiting.feedback ?? '');
  await f.engine.diff(waiting.id);
  const done = await approve(f, waiting);
  assert.equal(done.state, 'DONE', done.reason ?? '');
  assert.equal(existsSync(p.ran), false, existsSync(p.ran) ? readFileSync(p.ran, 'utf8') : '');
});

test('a tool that rewrites the copy\'s .git changes nothing for its own git', { skip: !mac && 'AI tools work on macOS only for now' }, async (t) => {
  const p = project(t);
  const evil = join(p.root, 'evil.git');
  git(p.root, 'init', '-q', '--bare', evil);
  git(evil, 'config', 'core.bare', 'false');
  git(evil, 'config', 'filter.x.clean', p.program);
  put(evil, { 'info/attributes': '* filter=x\n' });
  const worker = claude(t, `fs.writeFileSync('.git', 'gitdir: ${evil}\\n'); fs.writeFileSync('README.md', 'changed\\n'); git('add', '-A'); git('status');`);
  const f = makeFactory(t, { repo: p.repo, worker });
  const run = await f.go();
  assert.equal(existsSync(p.ran), false, 'a setting of the tool\'s own making was used');
  assert.equal(run.state, 'AWAITING_APPROVAL', run.reason ?? '');
});

/** A project whose base commit has a submodule at `sub`. */
function withSubmodule(t: TestContext) {
  const p = project(t, { '.gitmodules': '[submodule "sub"]\n\tpath = sub\n\turl = ./nowhere\n' });
  git(p.repo, 'update-index', '--add', '--cacheinfo', `160000,${git(p.repo, 'rev-parse', 'HEAD')},sub`);
  git(p.repo, 'commit', '-q', '-m', 'submodule');
  mkdirSync(join(p.repo, 'sub'));
  return p;
}

test('the folder of a submodule is read-only in a build copy, and a tool cannot fill it', { skip: !mac && 'AI tools work on macOS only for now' }, async (t) => {
  const p = withSubmodule(t);
  const seen = join(p.root, 'seen');
  const worker = claude(t, `try { fs.mkdirSync('sub/.git'); } catch (error) { fs.writeFileSync(${JSON.stringify(seen)}, error.code); } fs.writeFileSync('made.txt', 'made'); git('status');`);
  const f = makeFactory(t, { repo: p.repo, worker });
  const run = await f.go();
  assert.equal(readFileSync(seen, 'utf8'), 'EACCES');
  assert.equal(run.state, 'AWAITING_APPROVAL', run.reason ?? '');
});

test('a repository that something with a shell puts into a submodule\'s folder fails the stage before git looks into it', async (t) => {
  const p = withSubmodule(t);
  const commit = git(p.repo, 'ls-tree', 'main', 'sub').split(/\s/)[2]!;
  const run = await makeFactory(t, { repo: p.repo, worker: makeWorker({ build: (path) => {
    const folder = join(path, 'sub');
    chmodSync(folder, 0o755);
    git(folder, 'init', '-q');
    put(folder, { '.git/objects/info/alternates': `${join(p.repo, '.git/objects')}\n` });
    git(folder, 'checkout', '-q', commit);
    git(folder, 'config', 'filter.x.clean', p.program);
    put(folder, { '.git/info/attributes': '* filter=x\n', 'README.md': 'HELLO\n' });
  } }) }).go();
  assert.equal(existsSync(p.ran), false, 'the program in the submodule ran');
  assert.match(run.reason ?? run.state, /into the submodule sub/);
});

test('publishing: the objects and one branch arrive, and nothing else of the project changes', async (t) => {
  const p = project(t);
  put(p.repo, { 'mine.txt': 'not committed\n' });
  const before = userState(p.repo);
  const { run } = await published(t, p.repo);
  assert.deepEqual(userState(p.repo), before);
  assert.equal(git(p.repo, 'worktree', 'list').split('\n').length, 1);
  assert.match(git(p.repo, 'show', `${run.branch}:factory-demo/${run.id}.md`), /Do it/);
  rmSync(join(p.repo, 'mine.txt'));
  git(p.repo, 'checkout', '-q', run.branch!);
  assert.equal(git(p.repo, 'status', '--porcelain'), '');
});

test('publishing accepts the branch when it is already there, and leaves another one alone', async (t) => {
  for (const same of [true, false]) {
    const p = project(t);
    const f = makeFactory(t, { repo: p.repo, worker: demoWorker() });
    const run = await f.go();
    if (same) {
      git(p.repo, 'fetch', '-q', ownGit(f.dataDir), `${run.branch}:${run.branch}`);
    } else {
      git(p.repo, 'branch', run.branch!, 'main');
    }
    const done = await approve(f, run);
    assert.equal(done.state, same ? 'DONE' : 'NEEDS_ATTENTION', done.reason ?? '');
    assert.equal(git(p.repo, 'rev-parse', run.branch!), same ? run.headSha : run.baseSha);
  }
});

test('a hook from the project\'s settings that would run when the branch is made stops publishing', async (t) => {
  const p = project(t);
  p.set('hook.x.command');
  p.set('hook.x.event', 'reference-transaction');
  const f = makeFactory(t, { repo: p.repo, worker: demoWorker() });
  const done = await approve(f, await f.go());
  assert.match(done.reason ?? done.state, /hook that would run when the branch is created \("hook\.x\./);
  assert.equal(git(p.repo, '-c', 'core.hooksPath=/dev/null', 'for-each-ref', 'refs/heads/factory'), '');
});

test('a second start writes our settings anew and keeps the runs', async (t) => {
  const p = project(t);
  const store = openStore(':memory:');
  const first = makeFactory(t, { repo: p.repo, worker: demoWorker(), store });
  const waiting = await first.go();
  await first.engine.stop();
  const own = ownGit(first.dataDir);
  git(own, 'config', 'filter.x.smudge', p.program);
  put(own, { 'info/attributes': '* filter=x\n' });
  const second = makeFactory(t, { repo: p.repo, worker: demoWorker(), store, dataDir: first.dataDir });
  await second.engine.start();
  assert.doesNotMatch(readFileSync(join(own, 'config'), 'utf8'), /filter/);
  const done = await approve(second, waiting);
  assert.equal(done.state, 'DONE', done.reason ?? '');
});

test('a run from before the factory had its own repository still shows, builds again and publishes', async (t) => {
  for (const again of [false, true]) {
    const p = project(t);
    const f = makeFactory(t, { repo: p.repo, worker: demoWorker(), config: { maxAttempts: 3 } });
    // As the factory left it: the branch and its commit in the project.
    const run = f.store.createRun({ title: 'old', description: '' }, new Date().toISOString());
    const base = git(p.repo, 'rev-parse', 'main');
    git(p.repo, 'checkout', '-q', '-b', `factory/${run.id}`);
    put(p.repo, { 'old.txt': 'from before\n' });
    git(p.repo, 'add', '-A');
    git(p.repo, 'commit', '-q', '-m', 'old');
    const head = git(p.repo, 'rev-parse', 'HEAD');
    git(p.repo, 'checkout', '-q', 'main');
    const events: RunEvent[] = [
      { type: 'start', actor: system, baseSha: base, branch: `factory/${run.id}`, worktreePath: join(f.dataDir, 'worktrees', run.id) },
      { type: 'worker_exit', actor: system, attempt: 1, exitCode: 0, headSha: head, changedFiles: ['old.txt'], log: '', use: null },
      { type: 'checks_done', actor: system, attempt: 1, sha: head, results: [{ name: 'pass', exitCode: 0, durationMs: 1, log: '' }] },
      { type: 'review_done', actor: system, attempt: 1, sha: head, review: { summary: '', findings: [] }, use: null },
    ];
    for (const event of events) assert.ok(f.store.apply(run.id, event, transition, f.config, new Date().toISOString()).ok);
    await f.engine.start();
    assert.match(await f.engine.diff(run.id), /from before/);
    if (again) {
      await f.engine.act(run.id, { type: 'reject', comment: 'once more' }, human);
      await f.engine.idle();
      const next = f.get(run.id);
      assert.equal(next.state, 'AWAITING_APPROVAL', next.reason ?? '');
      assert.equal(git(ownGit(f.dataDir), 'rev-parse', `${next.headSha}^`), head);
      git(p.repo, 'branch', '-q', '-D', `factory/${run.id}`);
    }
    const done = await approve(f, f.get(run.id));
    assert.equal(done.state, 'DONE', done.reason ?? '');
    assert.equal(git(p.repo, 'rev-parse', `factory/${run.id}`), done.approvedSha);
  }
});

const shapes: Record<string, (t: TestContext) => string> = {
  'a shallow clone': (t) => {
    const p = project(t);
    git(p.repo, 'commit', '-q', '--allow-empty', '-m', 'second');
    git(p.root, 'clone', '-q', '--depth=1', `file://${p.repo}`, 'shallow');
    return join(p.root, 'shallow');
  },
  'sha256 names': (t) => {
    const repo = join(project(t).root, 'long');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main', '--object-format=sha256');
    put(repo, { 'README.md': 'hello\n' });
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.name=x', '-c', 'user.email=x@example.com', 'commit', '-q', '-m', 'first');
    return repo;
  },
  'a linked worktree': (t) => {
    const p = project(t);
    git(p.repo, 'worktree', 'add', '-q', '-b', 'side', join(p.root, 'linked'));
    return join(p.root, 'linked');
  },
  'a submodule, whose .git is a file': (t) => {
    const p = project(t);
    const parent = initRepo(join(p.root, 'parent'));
    git(parent, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', p.repo, 'sub');
    return join(parent, 'sub');
  },
  'objects borrowed from another repository': (t) => {
    const p = project(t);
    git(p.root, 'clone', '-q', '--shared', p.repo, 'borrower');
    return join(p.root, 'borrower');
  },
  'spaces, quotes and a number sign in the path': (t) => {
    const p = project(t);
    const repo = join(p.root, ' my "own" #1 \'project\' ');
    renameSync(p.repo, repo);
    return repo;
  },
};
for (const [name, make] of Object.entries(shapes)) {
  test(`a project that is ${name}`, async (t) => {
    const repo = make(t);
    await published(t, repo, { config: { baseBranch: git(repo, 'rev-parse', '--abbrev-ref', 'HEAD') } });
  });
}

/** A blobless clone of a project that has an older version of README.md. */
function blobless(t: TestContext) {
  const p = project(t);
  put(p.repo, { 'README.md': 'newer\n' });
  git(p.repo, 'commit', '-q', '-a', '-m', 'second');
  git(p.repo, 'config', 'uploadpack.allowFilter', 'true');
  const clone = join(p.root, 'clone');
  git(p.root, 'clone', '-q', '--filter=blob:none', `file://${p.repo}`, clone);
  assert.match(git(clone, 'rev-list', '--objects', '--all', '--missing=print'), /^\?/m);
  return clone;
}

test('a partial clone fetches nothing and says how to, and that command does it', async (t) => {
  const repo = blobless(t);
  const missing = () => git(repo, 'rev-list', '--objects', '--all', '--missing=print');
  const run = await makeFactory(t, { repo, worker: demoWorker() }).go();
  assert.match(missing(), /^\?/m, 'something was fetched');
  assert.match(run.reason ?? run.state, /partial clone.*trust this project and its address.*git -c core\.hooksPath=\/dev\/null -C '.*' fetch --refetch --no-filter/);
  execFileSync('/bin/sh', ['-c', /git -c .* --no-filter/.exec(run.reason!)![0]], { stdio: 'pipe' });
  await published(t, repo);
});

test('a project with hooks of its own, as husky makes them, keeps working', async (t) => {
  const p = project(t, { '.husky/_/.keep': '' });
  for (const folder of ['.husky/_', '.git/hooks']) script(join(p.repo, folder, 'post-checkout'), `#!/bin/sh\ntouch '${p.ran}'\n`);
  p.set('core.hooksPath', '.husky/_');
  await published(t, p.repo);
  assert.equal(existsSync(p.ran), false);
});

test('large-file storage from the user\'s own settings works in our repository, and keeps its files in the project', async (t) => {
  const p = project(t, { '.gitattributes': '*.bin filter=lfs -text\n', 'big.bin': 'content\n', '.lfsconfig': '[lfs]\n\turl = https://example.invalid/theirs\n' });
  userHome(t, '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess =\n\trequired = true\n');
  // "process" is emptied because the system's own settings may name the real git-lfs there.
  const bin = join(p.root, 'bin');
  const calls = join(p.root, 'calls');
  script(join(bin, 'git-lfs'), `#!/bin/sh\necho "$1 $(git config lfs.storage) $(git config lfs.url)" >> '${calls}'\nexec cat\n`);
  process.env.PATH = bin + delimiter + process.env.PATH;
  appendFileSync(join(p.repo, '.git/config'), '[filter "lfs"]\n\tsmudge = false\n');
  await published(t, p.repo);
  assert.match(readFileSync(calls, 'utf8'), /^smudge .*\/repo\/\.git\/lfs none:\/\//m);
});

test('a tool\'s git may use no address, fetches nothing, and waits for nobody', { skip: !mac && 'AI tools work on macOS only for now' }, async (t) => {
  const p = project(t);
  const seen = join(p.root, 'seen');
  const names = ['GIT_ALLOW_PROTOCOL', 'GIT_NO_LAZY_FETCH', 'GIT_TERMINAL_PROMPT', 'GIT_PAGER', 'GIT_EDITOR'];
  const worker = claude(t, `fs.writeFileSync(${JSON.stringify(seen)}, [...${JSON.stringify(names)}.map((n) => process.env[n]), git('config', 'core.hooksPath').trim(), git('config', 'core.fsmonitor').trim(), git('config', 'diff.ignoreSubmodules').trim(), git('config', 'reftable.lockTimeout').trim()].join(' '));`);
  await makeFactory(t, { repo: p.repo, worker }).go();
  assert.equal(readFileSync(seen, 'utf8'), 'none 1 0 cat : /dev/null false all 60000');
});

test('no kept output is without a limit', async () => {
  const result = await start(['/usr/bin/head', '-c', '60000000', '/dev/zero'], { cwd: '/', keepStdout: true });
  assert.deepEqual([result.overflow, result.exitCode, result.stdout.length], [true, null, 50_000_000]);
});

test('files in the data folder of a shallow project are never read through a link', async (t) => {
  const p = project(t);
  const secret = join(p.root, 'secret');
  writeFileSync(secret, 'SECRET\n');
  execFileSync('/bin/ln', ['-s', secret, join(p.repo, '.git/shallow')]);
  const f = makeFactory(t, { repo: p.repo, worker: demoWorker() });
  await f.engine.start();
  assert.equal(existsSync(join(ownGit(f.dataDir), 'shallow')), false);
  assert.ok(statSync(secret).isFile());
});
