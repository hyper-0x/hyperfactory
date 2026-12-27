// node --test scripts/ci/summary.test.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '../..');
const read = (file: string) => readFileSync(join(root, file), 'utf8');

function summary(results: Record<string, string>, wanted: Record<string, boolean>, why = '') {
  const done = spawnSync(join(root, 'scripts/ci/summary.sh'), {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      NEEDS: JSON.stringify(Object.fromEntries(Object.entries(results).map(([job, result]) => [job, { result }]))),
      WANTED: Object.entries(wanted).map(([job, is]) => `${job}=${is}\n`).join(''),
      WHY: why,
    },
  });
  return { red: done.status !== 0, out: done.stdout };
}

test('green only when every wanted check passed; a skipped one says why', () => {
  const done = summary({ decide: 'success', core: 'success', rust: 'skipped' }, { core: true, rust: false });
  assert.equal(done.red, false);
  assert.match(done.out, /^core: passed$/m);
  assert.match(done.out, /^rust: skipped on purpose \(the change does not touch what it checks\)$/m);
});
test('a wanted check that failed, was cancelled or did not run is red', () => {
  for (const [result, said] of [['failure', 'failed'], ['cancelled', 'cancelled'], ['skipped', 'did not run']] as const) {
    const done = summary({ decide: 'success', 'codex-mac': result }, { 'codex-mac': true });
    assert.ok(done.red, result);
    assert.ok(done.out.includes(`codex-mac: ${said}`), done.out);
  }
  assert.ok(summary({ decide: 'success', core: 'cancelled' }, { core: false }).red);
});
test('without a decision, or a word on whether a job was needed, it is red', () => {
  const none = summary({ decide: 'failure', core: 'skipped' }, { core: false });
  assert.ok(none.red);
  assert.doesNotMatch(none.out, /on purpose/);
  assert.ok(summary({ decide: 'success', core: 'success' }, {}).red);
});
test('a run that checks nothing says so', () => {
  const done = summary({ decide: 'success', core: 'skipped' }, { core: false }, 'the pull request run covers this push');
  assert.equal(done.red, false);
  assert.match(done.out, /skipped on purpose \(the pull request run covers this push\)/);
  assert.match(done.out, /^nothing was checked in this run$/m);
});

/** Job name -> its text. */
const jobs = (workflow: string) => Object.fromEntries(
  read(workflow).split(/^jobs:\n/m)[1]!.split(/^(?=  [a-z][\w-]*:\n)/m).filter((text) => /^  [a-z]/.test(text))
    .map((text) => [text.slice(2, text.indexOf(':')), text]),
);
test('every job of a workflow is in its summary, with the job\'s own condition', () => {
  for (const workflow of ['.github/workflows/ci.yml', '.github/workflows/windows.yml']) {
    const all = jobs(workflow);
    const last = all.summary!;
    const others = Object.keys(all).filter((job) => job !== 'summary');
    assert.deepEqual(last.match(/^    needs: \[(.*)\]$/m)![1]!.split(', ').sort(), others.sort(), workflow);
    for (const job of others.filter((name) => name !== 'decide')) {
      const condition = all[job]!.match(/^    if: (.*)$/m)?.[1];
      assert.ok(last.includes(`            ${job}=${condition ? `\${{ ${condition} }}` : 'true'}\n`), `${workflow}: ${job}`);
    }
  }
});
test('the Windows workflow runs every part of the trial', () => {
  const list = (file: string, pattern: RegExp) => read(file).match(pattern)![1]!.replaceAll("'", '').split(', ');
  const parts = list('scripts/windows/trial.mjs', /^const PARTS = \[(.*)\];$/m);
  assert.deepEqual(list('.github/workflows/windows.yml', /^        part: \[(.*)\]/m), parts);
  for (const [, named] of read('.github/workflows/windows.yml').matchAll(/matrix\.part == '([^']*)'/g)) assert.ok(parts.includes(named!), named);
  for (const part of parts) assert.ok(read('scripts/windows/trial.mjs').includes(`if (runs('${part}')) {`), part);
});
