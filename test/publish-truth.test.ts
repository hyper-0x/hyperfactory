// What the app says about a run and what the project has must agree: a run ends as published or as cancelled, never
// both, and nothing is published into another repository than the one the run started from. A `git` of ours on the
// PATH stops, delays, fails or swaps folders at the steps of publishing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Run, RunEvent, Store } from '../src/contract.ts';
import { createEngine } from '../src/engine/engine.ts';
import { demoWorker } from '../src/engine/demo-worker.ts';
import { openStore } from '../src/store/store.ts';
import { makeFactory, type Factory } from './factory.ts';
import { cleanup, eventually, git, human, initRepo, makeWorker, put, tempDir, tree } from './helpers.ts';
import { serve } from './serve.ts';

const POINTS = ['before-pack-objects', 'after-index-pack', 'before-update-ref', 'after-update-ref'] as const;
type Point = (typeof POINTS)[number];

/** A `git` that does what a test says before or after a step of publishing. */
function gate(t: TestContext) {
  const root = tempDir(t);
  const [bin, at] = [join(root, 'bin'), join(root, 'gate')];
  mkdirSync(bin);
  mkdirSync(at);
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh
w=
for a; do case "$a" in pack-objects|index-pack|update-ref) w=$a;; esac; done
[ -n "$w" ] && [ -f '${at}'/before-"$w" ] && . '${at}'/before-"$w"
'${real}' "$@"; code=$?
[ -n "$w" ] && [ -f '${at}'/after-"$w" ] && . '${at}'/after-"$w"
exit $code
`);
  chmodSync(join(bin, 'git'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = bin + delimiter + path;
  cleanup(t, () => { process.env.PATH = path; });
  const set = (point: Point | 'before-index-pack', script: string) => writeFileSync(join(at, point), script);
  const clear = () => { for (const point of [...POINTS, 'before-index-pack']) rmSync(join(at, point), { force: true }); rmSync(join(at, 'hold'), { force: true }); rmSync(join(at, 'at'), { force: true }); };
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
        const refused = await cancel(f, run.id);
        assert.ok(!refused.ok && PUT_BACK.test(refused.reason), JSON.stringify(refused));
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
