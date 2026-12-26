// What a check needs besides the commit: the project's ignored folders, its program, and an AI tool.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createConnections } from '../src/connections/connections.ts';
import { parseConfig } from '../src/core/guards.ts';
import { findCheckFolders, hasProgram } from '../src/engine/prepare.ts';
import { makeFactory } from './factory.ts';
import { git, human, initRepo, js, makeConfig, makeWorker, node, ownGit, put, script, sh, tempDir, tree } from './helpers.ts';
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

test('a check folder must be ignored by git and be a real folder of the project', async (t) => {
  await refused(t, project(t), { config: { checkFolders: ['packages'] } }, /the check folder packages is not ignored/);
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
  assert.equal(hasProgram('nosuchcommand', repo), false);
  assert.equal(hasProgram('sh', repo), true);
  assert.equal(hasProgram('./untracked.sh', repo), true);
  assert.equal(hasProgram('README.md', repo, '.'), false, 'not executable');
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

test('with no AI tool chosen a queued run fails once, and says where to choose one', async (t) => {
  const data = tempDir(t);
  const worker = createConnections({ dataDir: data, home: data, path: '' }).worker();
  const f = makeFactory(t, { worker, config: { maxAttempts: 3 } });
  const run = await f.go();
  assert.equal(run.state, 'NEEDS_ATTENTION');
  assert.equal(run.reason, 'Nothing is selected. Choose how agents run on the Connections screen.');
  assert.deepEqual([run.triesUsed, f.engine.unready()], [1, run.reason]);
});

test('with no AI tool chosen no run is made', async (t) => {
  const s = await serve(t);
  s.f.engine.unready = () => 'Nothing is selected. Choose how agents run on the Connections screen.';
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
  assert.equal(f.get(run.id).reason, `the project's folder is not there: ${f.repo}`);
});
