// What the app says about a run and what the project has must agree: a run ends as published or as cancelled, never
// both, and nothing is published into another repository than the one the run started from. A `git` of ours on the
// PATH stops, delays, fails or swaps folders at the steps of publishing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Run, RunEvent, Store } from '../src/contract.ts';
import { transition } from '../src/core/machine.ts';
import { createEngine } from '../src/engine/engine.ts';
import { demoWorker } from '../src/engine/demo-worker.ts';
import { openStore } from '../src/store/store.ts';
import { makeFactory, type Factory } from './factory.ts';
import { cleanup, eventually, git, human, initRepo, makeWorker, ownGit, put, system, tempDir, tree } from './helpers.ts';
import { serve } from './serve.ts';

const POINTS = ['before-pack-objects', 'after-index-pack', 'before-update-ref', 'after-update-ref'] as const;
type Point = (typeof POINTS)[number];
const OTHERS = ['before-index-pack', 'before-rev-parse', 'before-merge-base'] as const;
type Other = (typeof OTHERS)[number];

/** A `git` that does what a test says before or after a step of publishing. */
function gate(t: TestContext) {
  const root = tempDir(t);
  const [bin, at] = [join(root, 'bin'), join(root, 'gate')];
  mkdirSync(bin);
  mkdirSync(at);
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh
w=
for a; do case "$a" in pack-objects|index-pack|update-ref|rev-parse|merge-base) w=$a;; esac; done
[ -n "$w" ] && [ -f '${at}'/before-"$w" ] && . '${at}'/before-"$w"
'${real}' "$@"; code=$?
[ -n "$w" ] && [ -f '${at}'/after-"$w" ] && . '${at}'/after-"$w"
exit $code
`);
  chmodSync(join(bin, 'git'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = bin + delimiter + path;
  cleanup(t, () => { process.env.PATH = path; });
  const set = (point: Point | Other, script: string) => writeFileSync(join(at, point), script);
  const clear = () => { for (const point of [...POINTS, ...OTHERS]) rmSync(join(at, point), { force: true }); rmSync(join(at, 'hold'), { force: true }); rmSync(join(at, 'at'), { force: true }); };
  return {
    set, clear,
    /** Publishing stops there until `release`. */
    hold(point: Point) {
      clear();
      writeFileSync(join(at, 'hold'), '');
      set(point, `: > '${at}/at'; while [ -e '${at}/hold' ]; do sleep 0.02; done\n`);
    },
    reached: () => eventually('publishing to get there', 30_000, () => existsSync(join(at, 'at'))),
    release: () => rmSync(join(at, 'hold'), { force: true }),
  };
}

/** The store, with something done first at each event that is saved. */
function watched(before: (event: RunEvent) => RunEvent | void): Store {
  const store = openStore(':memory:');
  return { ...store, apply: (id, event, ...rest) => store.apply(id, before(event) ?? event, ...rest) };
}

const inProject = (repo: string, id: string) => git(repo, 'for-each-ref', '--format=%(objectname)', `refs/heads/factory/${id}`);

function agrees(f: Factory, id: string, repo = f.repo) {
  const run = f.get(id);
  assert.ok(['DONE', 'CANCELLED', 'NEEDS_ATTENTION', 'AWAITING_APPROVAL'].includes(run.state), run.state);
  assert.equal(inProject(repo, id), run.state === 'DONE' ? run.approvedSha : '', `the app says ${run.state}${run.reason ? ` (${run.reason})` : ''}`);
}

const approve = (f: Factory, run: Run) => f.engine.act(run.id, { type: 'approve', sha: run.headSha! }, human);
const cancel = (f: Factory, id: string) => f.engine.act(id, { type: 'cancel' }, human);

/** The service ends without a word, at whatever it is doing, and another one starts. */
async function restart(t: TestContext, f: Factory) {
  await f.engine.stop();
  const engine = createEngine({ store: f.store, config: f.config, worker: makeWorker(), dataDir: f.dataDir });
  cleanup(t, () => engine.stop());
  f.engine = engine;
  await engine.start();
  await engine.idle();
}

describe('cancel at the moment of publishing', () => {
  for (const point of POINTS) test(`cancel ${point}: not while publishing`, async (t) => {
    const g = gate(t);
    const f = makeFactory(t);
    const run = await f.go();
    g.hold(point);
    await approve(f, run);
    await g.reached();
    const refused = await cancel(f, run.id);
    g.release();
    await f.engine.idle();
    agrees(f, run.id);
    assert.ok(!refused.ok && /being published.*cannot be cancelled/.test(refused.reason), JSON.stringify(refused));
    assert.equal(f.get(run.id).state, 'DONE');
  });

  test('cancel after the branch is made, before that is saved', async (t) => {
    let at: (() => void) | undefined;
    const f = makeFactory(t, { store: watched((event) => { if (event.type === 'published') at?.(); }) });
    const run = await f.go();
    at = () => void cancel(f, run.id);
    await approve(f, run);
    await f.engine.idle();
    agrees(f, run.id);
  });

  for (const [what, script] of [['update-ref fails after it made the branch', 'code=1\n'], ['the stage runs out of time there', 'sleep 60\n']] as const) {
    test(`${what}: the project's ref decides`, async (t) => {
      const g = gate(t);
      const f = makeFactory(t, { config: { stageTimeoutMs: 10_000 } });
      const run = await f.go();
      g.set('after-update-ref', script);
      await approve(f, run);
      await f.engine.idle();
      agrees(f, run.id);
      await cancel(f, run.id);
      agrees(f, run.id);
    });
  }

  test('the publication cannot be saved: the next look finds it', async (t) => {
    let full = false;
    const f = makeFactory(t, { store: watched((event) => { if (full && (event.type === 'published' || event.type === 'failed')) throw new Error('disk full'); }) });
    const run = await f.go();
    full = true;
    await approve(f, run);
    await f.engine.idle();
    full = false;
    await restart(t, f);
    agrees(f, run.id);
  });

  for (const point of POINTS) test(`the service ends ${point} and starts again`, async (t) => {
    const g = gate(t);
    const f = makeFactory(t);
    const run = await f.go();
    g.hold(point);
    await approve(f, run);
    await g.reached();
    await f.engine.stop();
    g.release();
    await restart(t, f);
    agrees(f, run.id);
    assert.equal(f.get(run.id).state, point === 'after-update-ref' ? 'DONE' : 'NEEDS_ATTENTION');
    await cancel(f, run.id);
    agrees(f, run.id);
  });

  test('a run whose branch is in the project is not cancelled from needing attention, also after more commits there', async (t) => {
    const g = gate(t);
    let full = false;
    const f = makeFactory(t, { store: watched((event) => { if (full && (event.type === 'published' || event.type === 'failed')) throw new Error('disk full'); }) });
    const run = await f.go();
    full = true;
    await approve(f, run);
    await f.engine.idle();
    full = false;
    g.clear();
    git(f.repo, 'checkout', '-q', `factory/${run.id}`);
    put(f.repo, { 'more.txt': 'x' });
    git(f.repo, 'add', '-A');
    git(f.repo, 'commit', '-q', '-m', 'more');
    await restart(t, f);
    assert.equal(f.get(run.id).state, 'DONE');
  });

  test('many runs, cancelled, failed and restarted at any time', async (t) => {
    const g = gate(t);
    let seed = Number(process.env.SEED ?? 20261227);
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const f = makeFactory(t);
    await f.engine.start();
    for (let i = 0; i < 24; i++) {
      g.clear();
      const run = f.engine.createRun({ title: `run ${i}`, description: '' });
      await f.engine.idle();
      assert.equal(f.get(run.id).state, 'AWAITING_APPROVAL', f.get(run.id).reason ?? '');
      for (const point of POINTS) if (random(2)) g.set(point, `sleep 0.0${random(10)}\n`);
      if (!random(4)) g.set(random(2) ? 'after-update-ref' : 'before-update-ref', random(2) ? 'code=1\n' : 'exit 1\n');
      await approve(f, f.get(run.id));
      for (let step = 0; step < 3; step++) {
        await sleep(random(150));
        const what = random(5);
        if (what === 0 || what === 1) await cancel(f, run.id);
        else if (what === 2) await restart(t, f);
        else if (what === 3) await f.engine.act(run.id, { type: 'retry' }, human);
      }
      await f.engine.idle();
      agrees(f, run.id);
    }
  });

  test('over HTTP the refusal is a plain sentence', async (t) => {
    const g = gate(t);
    const s = await serve(t);
    const { id } = (await s.post('/api/runs', { title: 'x', description: '' })).json.run;
    await s.f.engine.idle();
    g.hold('after-update-ref');
    await s.post(`/api/runs/${id}/actions`, { type: 'approve', sha: s.f.get(id).headSha });
    await g.reached();
    const refused = await s.post(`/api/runs/${id}/actions`, { type: 'cancel' });
    g.release();
    await s.f.engine.idle();
    assert.equal(refused.status, 409);
    assert.match(refused.json.error, /being published/);
    agrees(s.f, id);
  });
});

/** A waiting run, and the project's folder moved away to `orig`. */
async function waiting(t: TestContext, store?: Store) {
  const f = makeFactory(t, { worker: demoWorker(), store });
  const run = await f.go();
  assert.equal(run.state, 'AWAITING_APPROVAL', run.reason ?? '');
  return { f, run, orig: `${f.repo}.orig` };
}

const IN_ITS_PLACE = {
  nothing: () => {},
  'an unrelated repository': (repo: string) => void initRepo(repo, { 'other.txt': 'another project\n' }),
  'a clone of the project': (repo: string, orig: string) => void git(join(repo, '..'), 'clone', '-q', orig, repo),
  'a copy of the folder': (repo: string, orig: string) => void execFileSync('cp', ['-R', orig, repo]),
};
/** Put the original folder back and press Retry. */
const PUT_BACK = /the original folder back at .*repo and press Retry, or open the project at its new place and start a new run/;
const everything = (repo: string) => (existsSync(repo) ? tree(repo) : {});

describe('the project\'s folder moved while a run waits for approval', () => {
  for (const [what, place] of Object.entries(IN_ITS_PLACE)) for (const restarted of [false, true]) {
    test(`${what} in its place, ${restarted ? 'after a restart' : 'with the service running on'}`, async (t) => {
      const { f, run, orig } = await waiting(t);
      if (restarted) await f.engine.stop();
      renameSync(f.repo, orig);
      place(f.repo, orig);
      const before = everything(f.repo);
      // With nothing there the service does not start at all.
      if (restarted && what === 'nothing') await assert.rejects(restart(t, f), /not there/);
      else {
        if (restarted) await restart(t, f);
        await approve(f, run);
        await f.engine.idle();
        assert.equal(f.get(run.id).state, 'NEEDS_ATTENTION');
        assert.match(f.get(run.id).reason!, PUT_BACK);
      }
      assert.deepEqual(everything(f.repo), before, 'nothing is written there');
      assert.equal(inProject(orig, run.id), '');

      rmSync(f.repo, { recursive: true, force: true });
      renameSync(orig, f.repo);
      if (restarted) await restart(t, f);
      await (f.get(run.id).state === 'AWAITING_APPROVAL' ? approve(f, run) : f.engine.act(run.id, { type: 'retry' }, human));
      await f.engine.idle();
      assert.equal(f.get(run.id).state, 'DONE', f.get(run.id).reason ?? '');
      agrees(f, run.id);
    });
  }

  for (const point of ['before-pack-objects', 'after-index-pack'] as const) test(`swapped for a clone ${point}: no branch there`, async (t) => {
    const g = gate(t);
    const { f, run, orig } = await waiting(t);
    const clone = join(f.root, 'clone');
    git(f.root, 'clone', '-q', f.repo, clone);
    const swap = `mv '${f.repo}' '${orig}' && mv '${clone}' '${f.repo}'\n`;
    if (point === 'after-index-pack') g.set(point, swap);
    else {
      // index-pack runs beside pack-objects and makes folders by path: it starts only when the swap is done.
      g.set(point, `${swap}: > '${f.root}/swapped'\n`);
      g.set('before-index-pack', `while ! [ -e '${f.root}/swapped' ]; do sleep 0.02; done\n`);
    }
    await approve(f, run);
    await f.engine.idle();
    assert.equal(f.get(run.id).state, 'NEEDS_ATTENTION', f.get(run.id).reason ?? '');
    assert.match(f.get(run.id).reason!, PUT_BACK);
    assert.equal(inProject(f.repo, run.id), '');
    assert.equal(inProject(orig, run.id), '');
  });

  test('swapped during a build: no check reads the other folder', async (t) => {
    const root = tempDir(t);
    let swap = () => {};
    const f = makeFactory(t, { root, worker: makeWorker({ build: (path) => { put(path, { 'c.txt': 'c' }); swap(); } }) });
    swap = () => { renameSync(f.repo, `${f.repo}.orig`); initRepo(f.repo); };
    const run = await f.go();
    assert.equal(run.state, 'NEEDS_ATTENTION');
    assert.match(run.reason!, PUT_BACK);
    assert.ok(!f.store.events(run.id).some((e) => e.event.type === 'checks_done'));
  });

  test('history rewritten so that the base commit is gone: nothing is published', async (t) => {
    const { f, run } = await waiting(t);
    git(f.repo, 'commit', '-q', '--amend', '-m', 'rewritten');
    git(f.repo, 'reflog', 'expire', '--expire=now', '--all');
    git(f.repo, 'gc', '-q', '--prune=now');
    await approve(f, run);
    await f.engine.idle();
    assert.equal(f.get(run.id).state, 'NEEDS_ATTENTION');
    assert.match(f.get(run.id).reason!, /no longer has the commit this run started from/);
    assert.equal(inProject(f.repo, run.id), '');
  });

  test('a run from before the folder was noted is published where its base commit is', async (t) => {
    const { f, run } = await waiting(t, watched((event) => (event.type === 'start' ? { ...event, project: undefined } : event)));
    assert.equal(f.get(run.id).project, undefined);
    await approve(f, run);
    await f.engine.idle();
    agrees(f, run.id);
    assert.equal(f.get(run.id).state, 'DONE');
  });
});

/** A run that needs attention, whose branch is in the project although that could not be saved. */
async function unsaved(t: TestContext, repo?: string, root?: string) {
  let full = false;
  const f = makeFactory(t, { repo, root, store: watched((event) => { if (full && (event.type === 'published' || event.type === 'failed')) throw new Error('disk full'); }) });
  const run = await f.go();
  full = true;
  await approve(f, run);
  await f.engine.idle();
  full = false;
  // As the next start would mark it, if it could not look.
  assert.ok(f.store.apply(run.id, { type: 'failed', actor: system, attempt: 1, reason: 'interrupted' }, transition, f.config, new Date().toISOString()).ok);
  return { f, run, branch: join(f.repo, '.git/refs/heads/factory', run.id) };
}

/** Takes the right to read `path`, and returns how to give it back. */
function closed(t: TestContext, path: string) {
  const mode = statSync(path).mode;
  chmodSync(path, 0);
  cleanup(t, () => { if (existsSync(path)) chmodSync(path, mode); });
  return () => chmodSync(path, mode);
}

/** The first git with tables for branch names. */
const tables = /git version (\d+)\.(\d+)/.exec(execFileSync('git', ['version'], { encoding: 'utf8' }))!.slice(1).map(Number);
const reftable = tables[0]! > 2 || tables[1]! >= 45;

describe('git cannot say whether the branch is there', () => {
  type Broken = (t: TestContext, x: Awaited<ReturnType<typeof unsaved>>, g: ReturnType<typeof gate>) => () => void;
  const ahead = (repo: string, id: string) => {
    git(repo, 'checkout', '-q', `factory/${id}`);
    put(repo, { 'more.txt': 'x' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'more');
    git(repo, 'checkout', '-q', 'main');
  };
  const broken: Record<string, Broken> = {
    'the branch file cannot be read': (t, x) => closed(t, x.branch),
    'the folder of the branch cannot be read': (t, x) => closed(t, dirname(x.branch)),
    'the packed branches cannot be read': (t, x) => { git(x.f.repo, 'pack-refs', '--all'); return closed(t, join(x.f.repo, '.git/packed-refs')); },
    'the git folder cannot be read': (t, x) => closed(t, join(x.f.repo, '.git')),
    'rev-parse is killed, as after a time limit': (_t, _x, g) => { g.set('before-rev-parse', 'case "$*" in *refs/heads/factory/*) kill -9 $$;; esac\n'); return g.clear; },
    'merge-base fails': (_t, x, g) => { ahead(x.f.repo, x.run.id); g.set('before-merge-base', 'exit 128\n'); return g.clear; },
  };
  for (const [what, breaks] of Object.entries(broken)) test(`${what}: not cancelled`, async (t) => {
    const g = gate(t);
    const x = await unsaved(t);
    const mend = breaks(t, x, g);
    const refused = await cancel(x.f, x.run.id);
    mend();
    assert.ok(!refused.ok && /^Not cancelled, because/.test(refused.reason), JSON.stringify(refused));
    assert.equal(x.f.get(x.run.id).state, 'NEEDS_ATTENTION');
    const now = await cancel(x.f, x.run.id);
    assert.ok(!now.ok && /was published/.test(now.reason), JSON.stringify(now));
    assert.equal(x.f.get(x.run.id).state, 'DONE');
  });

  test('branches kept in tables that cannot be read: not cancelled', { skip: !reftable && 'git before 2.45' }, async (t) => {
    const repo = join(tempDir(t), 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main', '--ref-format=reftable');
    git(repo, 'config', 'user.name', 'User');
    git(repo, 'config', 'user.email', 'user@example.com');
    put(repo, { 'README.md': 'x' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'first');
    const x = await unsaved(t, repo);
    const mend = closed(t, join(repo, '.git/reftable'));
    const refused = await cancel(x.f, x.run.id);
    mend();
    assert.ok(!refused.ok && /^Not cancelled, because/.test(refused.reason), JSON.stringify(refused));
    assert.equal(x.f.get(x.run.id).state, 'NEEDS_ATTENTION');
  });
});

/** An approved run whose publishing was begun and failed, so that only the project can say what came of it. */
async function begun(t: TestContext, store?: Store) {
  const g = gate(t);
  const f = makeFactory(t, { store });
  const run = await f.go();
  g.set('before-update-ref', 'exit 1\n');
  await approve(f, run);
  await f.engine.idle();
  g.clear();
  assert.equal(f.get(run.id).state, 'NEEDS_ATTENTION');
  assert.equal(f.get(run.id).written, true);
  return { f, run };
}

describe('cancel of an approved run whose folder is gone', () => {
  for (const [what, place] of Object.entries(IN_ITS_PLACE)) test(`${what} in its place: cancelled, and said that it could not be checked`, async (t) => {
    const { f, run } = await begun(t);
    renameSync(f.repo, `${f.repo}.orig`);
    place(f.repo, `${f.repo}.orig`);
    assert.ok((await cancel(f, run.id)).ok);
    assert.equal(f.get(run.id).state, 'CANCELLED');
    assert.ok(f.get(run.id).reason!.includes(`could not be checked whether the change had reached the project at ${f.repo}`), f.get(run.id).reason!);
  });

  test('the right folder with no branch: plainly cancelled', async (t) => {
    const { f, run } = await begun(t);
    assert.ok((await cancel(f, run.id)).ok);
    assert.deepEqual([f.get(run.id).state, f.get(run.id).reason], ['CANCELLED', null]);
  });

  test('gone before anything was written: plainly cancelled', async (t) => {
    const { f, run, orig } = await waiting(t);
    renameSync(f.repo, orig);
    await approve(f, run);
    await f.engine.idle();
    assert.equal(f.get(run.id).written, false);
    assert.ok((await cancel(f, run.id)).ok);
    assert.deepEqual([f.get(run.id).state, f.get(run.id).reason], ['CANCELLED', null]);
  });
});

test('no run starts while git cannot say which git folder the project has', async (t) => {
  const g = gate(t);
  const f = makeFactory(t);
  await f.engine.start();
  g.set('before-rev-parse', 'case "$*" in *--git-common-dir*) exit 128;; esac\n');
  const run = f.engine.createRun({ title: 'x', description: '' });
  await f.engine.idle();
  assert.equal(f.get(run.id).state, 'QUEUED');
  assert.match(f.engine.waiting()!, /git cannot say which git folder the project has/);
  g.clear();
  f.engine.createRun({ title: 'y', description: '' });
  await f.engine.idle();
  assert.equal(f.get(run.id).state, 'AWAITING_APPROVAL');
  assert.ok(f.get(run.id).project);
});

test('a linked worktree whose main folder moved, with another where it was: nothing goes into that one', async (t) => {
  const root = tempDir(t);
  const [main, moved, project] = [initRepo(join(root, 'main')), join(root, 'main-moved'), join(root, 'linked')];
  git(main, 'worktree', 'add', '-q', '-b', 'work', project);
  const f = makeFactory(t, { root, repo: project });
  const run = await f.go();
  renameSync(main, moved);
  git(moved, 'worktree', 'repair', project);
  git(root, 'clone', '-q', '--no-hardlinks', moved, main);
  const before = tree(join(main, '.git/objects'));
  await approve(f, run);
  await f.engine.idle();
  assert.deepEqual(tree(join(main, '.git/objects')), before);
  assert.equal(f.get(run.id).state, 'DONE', f.get(run.id).reason ?? '');
  agrees(f, run.id);
});

/** Somebody's branch of the run's name, one commit ahead of what was approved, which the project is given first. */
function aheadBranch(f: Factory, run: Run) {
  git(f.repo, 'fetch', '-q', ownGit(f.dataDir), run.headSha!);
  const own = git(f.repo, 'commit-tree', '-p', run.headSha!, '-m', 'mine', `${run.headSha}^{tree}`);
  git(f.repo, 'branch', `factory/${run.id}`, own);
  return own;
}

describe('a branch of the run\'s name that is ahead of the approved commit', () => {
  test('made before we wrote: nothing is published, and the sentence says what to do', async (t) => {
    const f = makeFactory(t);
    const run = await f.go();
    const own = aheadBranch(f, run);
    await approve(f, run);
    await f.engine.idle();
    assert.equal(f.get(run.id).state, 'NEEDS_ATTENTION');
    assert.equal(f.get(run.id).written, false);
    assert.match(f.get(run.id).reason!, new RegExp(`already has a branch factory/${run.id} that is not the approved commit.*rename or delete that branch, then press Retry`));
    await restart(t, f);
    assert.equal(f.get(run.id).state, 'NEEDS_ATTENTION');
    assert.equal(inProject(f.repo, run.id), own);
    git(f.repo, 'branch', '-m', `factory/${run.id}`, 'kept');
    await f.engine.act(run.id, { type: 'retry' }, human);
    await f.engine.idle();
    agrees(f, run.id);
    assert.equal(f.get(run.id).state, 'DONE');
  });

  test('made before we wrote: cancel is plain, and the branch stays', async (t) => {
    const f = makeFactory(t);
    const run = await f.go();
    const own = aheadBranch(f, run);
    await approve(f, run);
    await f.engine.idle();
    assert.ok((await cancel(f, run.id)).ok);
    assert.deepEqual([f.get(run.id).state, f.get(run.id).reason], ['CANCELLED', null]);
    assert.equal(inProject(f.repo, run.id), own);
  });

  for (const [point, state] of [['after-index-pack', 'NEEDS_ATTENTION'], ['before-update-ref', 'DONE']] as const) {
    test(`made while the service was gone ${point}: ${state === 'DONE' ? 'published' : 'not published'}`, async (t) => {
      const g = gate(t);
      const f = makeFactory(t);
      const run = await f.go();
      g.hold(point);
      await approve(f, run);
      await g.reached();
      await f.engine.stop();
      g.clear();
      aheadBranch(f, run);
      await restart(t, f);
      assert.equal(f.get(run.id).state, state, f.get(run.id).reason ?? '');
      if (state !== 'DONE') return;
      // The record names what was approved, not where the branch has got to.
      const published = f.store.events(run.id).map((e) => e.event).find((e) => e.type === 'published')!;
      assert.equal(published.sha, run.headSha);
      assert.equal(f.get(run.id).approvedSha, run.headSha);
    });
  }

  test('exactly the approved commit, made by someone else, is accepted', async (t) => {
    const f = makeFactory(t);
    const run = await f.go();
    git(f.repo, 'fetch', '-q', ownGit(f.dataDir), run.headSha!);
    git(f.repo, 'branch', `factory/${run.id}`, run.headSha!);
    await approve(f, run);
    await f.engine.idle();
    agrees(f, run.id);
    assert.equal(f.get(run.id).state, 'DONE');
  });
});

test('the note that our writing has begun is saved before update-ref starts', async (t) => {
  const g = gate(t);
  const started = join(tempDir(t), 'started');
  let early: boolean | undefined;
  const f = makeFactory(t, { store: watched((event) => {
    if (event.type !== 'writing') return;
    // Nothing else of ours runs meanwhile; a git that was started before this does.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    early = existsSync(started);
  }) });
  const run = await f.go();
  g.set('before-update-ref', `: > '${started}'\n`);
  await approve(f, run);
  await f.engine.idle();
  assert.equal(early, false);
  assert.ok(existsSync(started));
  assert.equal(f.get(run.id).state, 'DONE');
});

test('a link is looked for in the git folder that is written to, not the one of the start', async (t) => {
  const root = tempDir(t);
  const [main, moved, project, outside] = [initRepo(join(root, 'main')), join(root, 'main-moved'), join(root, 'linked'), join(root, 'outside')];
  git(main, 'worktree', 'add', '-q', '-b', 'work', project);
  const f = makeFactory(t, { root, repo: project });
  const run = await f.go();
  renameSync(main, moved);
  git(moved, 'worktree', 'repair', project);
  mkdirSync(outside);
  symlinkSync(outside, join(moved, '.git/refs/heads/factory'));
  await approve(f, run);
  await f.engine.idle();
  assert.equal(f.get(run.id).state, 'NEEDS_ATTENTION');
  assert.match(f.get(run.id).reason!, /is a link/);
  assert.deepEqual(tree(outside), {});
});
