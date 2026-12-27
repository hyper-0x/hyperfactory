// What a check needs besides the commit: the project's ignored folders, its program, and an AI tool.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createConnections } from '../src/connections/connections.ts';
import { parseConfig } from '../src/core/guards.ts';
import { deleteFolder } from '../src/engine/git.ts';
import { canStart, findCheckFolders } from '../src/engine/prepare.ts';
import { makeFactory } from './factory.ts';
import { eventually, git, human, initRepo, js, linux, mac, makeConfig, makeWorker, node, ownGit, put, script, sh, tempDir, tree } from './helpers.ts';
import { serve } from './serve.ts';

/** A project with installed packages, as npm leaves a workspace: files, a tool and a link to its own package. */
function project(t: TestContext, files: Record<string, string> = {}) {
  const repo = initRepo(join(tempDir(t), 'repo'), { '.gitignore': 'node_modules/\n', 'packages/own/index.js': 'module.exports = 1;\n', ...files });
  put(repo, { 'node_modules/dep/index.js': 'module.exports = "dep";\n', 'node_modules/.cache/old': 'old\n' });
  script(join(repo, 'node_modules/.bin/tool'), '#!/bin/sh\necho tool ran\n');
  symlinkSync('../packages/own', join(repo, 'node_modules/own'));
  return repo;
}
const withFolders = { checkFolders: ['node_modules'] };

test('a check gets a copy of its own of the folders; the build, the review and the commit do not', async (t) => {
  const repo = project(t);
  execFileSync('/usr/bin/mkfifo', [join(repo, 'node_modules/pipe')]);
  const before = tree(join(repo, 'node_modules/.cache'));
  const seen: boolean[] = [];
  const worker = makeWorker({
    build: (path) => { seen.push(existsSync(join(path, 'node_modules'))); put(path, { 'note.md': 'n\n' }); },
    review: ({ worktreePath }) => { seen.push(existsSync(join(worktreePath, 'node_modules'))); return JSON.stringify({ summary: '', findings: [] }); },
  });
  const checks = [
    sh('use', 'node -e "require(\'dep\'); require(\'own\')" && node_modules/.bin/tool && readlink node_modules/own && echo new > node_modules/.cache/new && echo changed > node_modules/dep/index.js'),
    { name: 'installed tool', command: ['node_modules/.bin/tool'] },
    sh('again', 'cat node_modules/dep/index.js; ls node_modules/.cache; git status --short'),
  ];
  const f = makeFactory(t, { repo, worker, config: { ...withFolders, checks } });
  const run = await f.go();
  assert.equal(run.state, 'AWAITING_APPROVAL', run.reason ?? run.feedback ?? '');
  assert.match(f.log(run.id, 'use'), /tool ran\n..\/packages\/own\n/);
  assert.equal(f.log(run.id, 'again'), 'module.exports = "dep";\nold\n');
  assert.deepEqual(seen, [false, false]);
  assert.equal(git(ownGit(f.dataDir), 'diff', '--name-only', run.baseSha!, run.headSha!), 'note.md');
  assert.deepEqual(tree(join(repo, 'node_modules/.cache')), before);
  assert.equal(readFileSync(join(repo, 'node_modules/dep/index.js'), 'utf8'), 'module.exports = "dep";\n');
  assert.equal(readlinkSync(join(repo, 'node_modules/own')), '../packages/own');
});

/** A run that must fail before any build. */
async function refused(t: TestContext, repo: string, config: Parameters<typeof makeFactory>[1], reason: RegExp) {
  let builds = 0;
  const f = makeFactory(t, { repo, worker: makeWorker({ build: (path) => { builds++; put(path, { 'note.md': 'n\n' }); } }), config: { maxAttempts: 3, ...config?.config } });
  const run = await f.go();
  assert.equal(run.state, 'NEEDS_ATTENTION', run.feedback ?? '');
  assert.match(run.reason!, reason);
  assert.deepEqual([builds, run.triesUsed], [0, 1]);
  return { f, run };
}

test('a check folder that is not there fails before the build, and works once it is', async (t) => {
  const repo = project(t);
  renameSync(join(repo, 'node_modules'), join(repo, '../away'));
  const { f, run } = await refused(t, repo, { config: withFolders }, /^node_modules is not in the project: install its packages first \(npm install\), then retry$/);
  renameSync(join(repo, '../away'), join(repo, 'node_modules'));
  await f.engine.act(run.id, { type: 'retry' }, human);
  await f.engine.idle();
  assert.equal(f.get(run.id).state, 'AWAITING_APPROVAL', f.get(run.id).reason ?? '');
});

test('a new run works once the ignore rule is committed, with the setup saved before', async (t) => {
  const repo = project(t, { '.gitignore': '\n' });
  const { f } = await refused(t, repo, { config: withFolders }, /node_modules is not ignored by git/);
  put(repo, { '.gitignore': 'node_modules/\n' });
  git(repo, 'commit', '-q', '-m', 'ignore', '.gitignore');
  const again = await f.go();
  assert.equal(again.state, 'AWAITING_APPROVAL', again.reason ?? '');
});

test('a check folder must be ignored by git and be a real folder of the project', async (t) => {
  await refused(t, project(t), { config: { checkFolders: ['packages'] } }, /^the check folder packages is not ignored by git in the version this run started from: add it to \.gitignore, commit that on the branch "main", then start a new run$/);
  const linked = project(t);
  renameSync(join(linked, 'node_modules'), join(linked, '../elsewhere'));
  symlinkSync('../elsewhere', join(linked, 'node_modules'));
  await refused(t, linked, { config: withFolders }, /not a real folder of the project/);
  const through = project(t);
  mkdirSync(join(through, '../out/node_modules'), { recursive: true });
  symlinkSync('../out', join(through, 'sub'));
  await refused(t, through, { config: { checkFolders: ['sub/node_modules'] } }, /not a real folder of the project/);
});

test('what the commit under check has where a folder belongs stays, and the run fails', async (t) => {
  for (const change of [
    (path: string) => { put(path, { 'packages/own/node_modules/mine': 'x\n' }); git(path, 'add', '-f', 'packages/own/node_modules/mine'); },
    (path: string) => { rmSync(join(path, 'packages/own'), { recursive: true }); symlinkSync('/private/tmp', join(path, 'packages/own')); },
  ]) {
    const repo = project(t);
    put(repo, { 'packages/own/node_modules/theirs': 'y\n' });
    const f = makeFactory(t, { repo, worker: makeWorker({ build: change }), config: { checkFolders: ['packages/own/node_modules'] } });
    const run = await f.go();
    assert.equal(run.state, 'NEEDS_ATTENTION');
    assert.match(run.reason!, /the commit has something of its own where the check folder packages\/own\/node_modules belongs/);
  }
});

test('a check whose program is not there costs no build', async (t) => {
  const repo = project(t);
  const checks = [{ name: 'typo', command: ['nosuchcommand', '--all'] }];
  await refused(t, repo, { config: { checks } }, /^the check "nosuchcommand --all" cannot start: there is no program nosuchcommand$/);
  await refused(t, repo, { config: { checks: [{ name: 'x', command: ['./run-tests'] }] } }, /there is no program \.\/run-tests/);
  // Not in the base, though the project's own folder has it.
  script(join(repo, 'untracked.sh'), '#!/bin/sh\n');
  await refused(t, repo, { config: { checks: [{ name: 'x', command: ['./untracked.sh'] }] } }, /there is no program \.\/untracked\.sh/);
  const committed = project(t);
  script(join(committed, 'run-tests'), '#!/bin/sh\n');
  git(committed, 'add', 'run-tests');
  git(committed, 'commit', '-q', '-m', 'script');
  const f = makeFactory(t, { repo: committed, config: { checks: [{ name: 'x', command: ['./run-tests'] }, js('node', '0')] } });
  assert.equal((await f.go()).state, 'AWAITING_APPROVAL');
});

test('findCheckFolders: every ignored node_modules that is not inside another, and nothing else', async (t) => {
  const repo = project(t, { '.gitignore': 'node_modules/\n/dist\n' });
  put(repo, { 'packages/own/node_modules/a/node_modules/b/i.js': '1', 'new/node_modules/c/i.js': '1', 'new/file': '1', 'dist/x': '1' });
  assert.deepEqual((await findCheckFolders(repo)).sort(), ['new/node_modules', 'node_modules', 'packages/own/node_modules']);
});

test('checkFolders in the settings', () => {
  const { checkFolders: _, ...without } = { checkFolders: undefined, ...makeConfig('/r') };
  assert.ok(parseConfig(without).ok);
  assert.ok(parseConfig({ ...without, checkFolders: ['node_modules', 'web/node_modules/'] }).ok);
  for (const bad of ['node_modules', [''], ['/abs'], ['../x'], ['a/../b'], ['./a'], ['.git/x'], ['a', 'a/b'], ['a/', 'A'], [1]]) {
    assert.equal(parseConfig({ ...without, checkFolders: bad }).ok, false, JSON.stringify(bad));
  }
});

test('with no AI tool chosen queued runs wait, say why, and start once one is chosen', async (t) => {
  const data = tempDir(t);
  const none = createConnections({ dataDir: data, home: data, path: '' }).worker();
  let chosen = false;
  const fake = makeWorker();
  const worker = { unready: () => (chosen ? null : none.unready!()), pin: () => fake.pin() };
  const f = makeFactory(t, { worker });
  const run = await f.go();
  assert.deepEqual([run.state, run.triesUsed], ['QUEUED', 0]);
  assert.equal(f.engine.waiting(), 'Queued runs wait: No tool is chosen. Choose one on the Connections screen.');
  chosen = true;
  await eventually('built', 30_000, () => f.get(run.id).state === 'AWAITING_APPROVAL');
  assert.equal(f.engine.waiting(), null);
});

test('with no AI tool chosen no run is made', async (t) => {
  const s = await serve(t);
  s.f.engine.unready = () => 'No tool is chosen. Choose one on the Connections screen.';
  const reply = await s.post('/api/runs', { title: 'x', description: '' });
  assert.deepEqual([reply.status, reply.json], [409, { error: s.f.engine.unready() }]);
  assert.deepEqual(s.f.store.listRuns(), []);
});

test('a project whose folder is away is named as that', async (t) => {
  const f = makeFactory(t);
  const run = await f.go();
  renameSync(f.repo, `${f.repo}-away`);
  await f.engine.act(run.id, { type: 'approve', sha: run.headSha! }, human);
  await f.engine.idle();
  assert.ok(f.get(run.id).reason!.startsWith("the project's folder is not there"), f.get(run.id).reason!);
  assert.ok(f.get(run.id).reason!.includes(`put the original folder back at ${f.repo} and press Retry`));
});

test('canStart asks the commit of the base branch, not the open checkout, also of a bare project', async (t) => {
  const repo = project(t);
  script(join(repo, 'bin/run'), '#!/bin/sh\n');
  put(repo, { 'bin/plain': 'x' });
  symlinkSync('bin', join(repo, 'linked'));
  symlinkSync('run', join(repo, 'bin/again'));
  symlinkSync(join(repo, 'bin/run'), join(repo, 'bin/absolute'));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'programs');
  script(join(repo, 'later.sh'), '#!/bin/sh\n');
  const bare = join(tempDir(t), 'bare.git');
  git(repo, 'clone', '-q', '--bare', repo, bare);
  const asked = async (where: string, program: string, path?: string) => canStart(where, 'main', program, ['node_modules'], where, path);
  for (const where of [repo, bare]) {
    for (const yes of ['sh', './bin/run', 'linked/again']) assert.equal(await asked(where, yes), true, yes);
    for (const no of ['nosuchcommand', './bin/plain', './later.sh', './bin', '../x', './bin/absolute/x']) assert.equal(await asked(where, no), false, no);
  }
  assert.equal(await asked(repo, 'node_modules/.bin/tool'), true);
  assert.equal(await asked(repo, './bin/absolute'), false, 'it leads into the project');
  assert.equal(await asked(repo, join(repo, 'bin/run')), false, 'checks cannot read it');
  assert.equal(await asked(repo, 'tool', join(repo, 'node_modules/.bin')), false);
  assert.equal(await asked(repo, 'run', 'bin'), true);
});

test('a check script that is only in the change: the message says where it must be', async (t) => {
  await refused(t, project(t), { config: { checks: [{ name: 'x', command: ['./new.sh'] }] } }, /there is no program \.\/new\.sh; it must be an executable file in the base branch "main": commit it there, then start a new run/);
});

test('a check folder that cannot be copied is found before the first build', async (t) => {
  const repo = project(t);
  put(repo, { 'node_modules/secret': 'x' });
  chmodSync(join(repo, 'node_modules/secret'), 0);
  await refused(t, repo, { config: withFolders }, /the check folder node_modules could not be copied/);
});

test('a copy with paths longer than the system takes can still be deleted', async (t) => {
  const folder = join(tempDir(t), 'deep');
  mkdirSync(folder);
  execFileSync('/bin/sh', ['-c', 'i=0; while [ $i -lt 30 ]; do n=dddddddddddddddddddddddddddddddddddddddddddddddddd; mkdir $n; cd -P $n; i=$((i+1)); done'], { cwd: folder });
  await deleteFolder(folder);
  assert.equal(existsSync(folder), false);
});

/** A run of these checks in this project, which must reach a person. */
async function passes(t: TestContext, repo: string, checks: ReturnType<typeof sh>[], config: object = {}, dataDir?: string) {
  const f = makeFactory(t, { repo, dataDir, config: { ...config, checks } });
  const run = await f.go();
  assert.equal(run.state, 'AWAITING_APPROVAL', `${run.reason ?? run.feedback}\n${f.store.events(run.id).some((e) => e.event.type === 'checks_done') ? f.log(run.id) : ''}`);
  return { f, run };
}

test('checks cannot read or start anything of the project, by its path or through a link', async (t) => {
  const repo = project(t);
  symlinkSync(join(repo, 'packages/own'), join(repo, 'node_modules/absolute'));
  script(join(repo, 'node_modules/.bin/mine'), '#!/bin/sh\necho mine\n');
  const real = realpathSync(repo);
  const checks = [
    sh('path', `! cat ${real}/README.md && test -z "$(ls -A ${real})" && ! cat ${repo}/README.md && ! ${real}/node_modules/.bin/mine && ! cat ${real}/.git/config`),
    sh('link', '! cat node_modules/absolute/index.js && ! node -e "require(\'absolute\')" && cat node_modules/own/index.js'),
  ];
  await passes(t, repo, checks, withFolders);
});

test('odd things in a check folder do no harm', { skip: !linux && 'Linux only' }, async (t) => {
  const repo = project(t);
  const before = readFileSync(join(repo, 'README.md'), 'utf8');
  linkSync(join(repo, 'README.md'), join(repo, 'node_modules/hard'));
  script(join(repo, 'node_modules/setuid'), '#!/bin/sh\n');
  chmodSync(join(repo, 'node_modules/setuid'), 0o4755);
  put(repo, { 'node_modules/locked/x': 'x' });
  chmodSync(join(repo, 'node_modules/locked'), 0o500);
  execFileSync('python3', ['-c', 'import socket; socket.socket(socket.AF_UNIX).bind("s")'], { cwd: join(repo, 'node_modules') });
  const { f, run } = await passes(t, repo, [sh('x', 'echo CHANGED >> node_modules/hard && test -S node_modules/s && test -f node_modules/locked/x')], withFolders);
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), before);
  assert.deepEqual(readdirSync(join(f.dataDir, 'worktrees', run.id)), []);
});

test('nor of the main checkout whose git folder a linked worktree shares', async (t) => {
  const main = project(t);
  const linked = join(tempDir(t), 'linked');
  git(main, 'worktree', 'add', '-q', '-b', 'other', linked);
  await passes(t, linked, [sh('x', `! cat ${realpathSync(main)}/.git/config && ! cat ${realpathSync(main)}/README.md && git log -1 && git status`)], { baseBranch: 'other' });
});

test('npm, workspaces, make, cargo and git work in a check, also with the data folder inside the project', async (t) => {
  const repo = initRepo(join(tempDir(t), 'repo'), {
    '.gitignore': 'node_modules/\n/data/\n',
    'package.json': JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'], scripts: { test: 'node test.js && tool' } }),
    'test.js': "require('own'); require('node:fs').realpathSync('.');\n",
    'packages/own/package.json': '{"name":"own","version":"1.0.0"}',
    'packages/own/index.js': '',
    'Makefile': 'all:\n\t@echo made\n',
    'Cargo.toml': '[package]\nname = "r"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n\n[lib]\npath = "lib.rs"\n',
    'lib.rs': '#[test]\nfn works() {}\n',
  });
  script(join(repo, 'node_modules/.bin/tool'), '#!/bin/sh\necho tool ran\n');
  symlinkSync('../packages/own', join(repo, 'node_modules/own'));
  const checks = [
    sh('npm', 'npm test && npm run test --workspaces --if-present'),
    sh('make', 'make'),
    sh('git', 'git status --short && git log -1 --format=%s && git diff HEAD~0 --stat'),
    // On Linux rustup's tools are in the home folder, which checks do not see (SPEC.md, "Limits").
    ...(mac && spawnSync('cargo', ['--version']).status === 0 ? [sh('cargo', 'cargo test --offline')] : []),
  ];
  await passes(t, repo, checks, withFolders, join(repo, 'data'));
  await passes(t, repo, checks, withFolders);
});

test('a project inside the data folder stays closed', async (t) => {
  const data = join(tempDir(t), 'data');
  const repo = initRepo(join(data, 'repo'));
  await passes(t, repo, [sh('x', `! cat ${realpathSync(repo)}/README.md && git log -1`)], {}, data);
});
