// Linux: a mount that goes while bubblewrap makes a sandbox (a container that stops, a disk pulled out) stops it.
// It is then made again, and only when the command was never started (sweep.ts).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { run } from '../src/engine/process.ts';
import { sandboxed } from '../src/engine/sandbox.ts';
import { runStage } from '../src/engine/sweep.ts';
import { linux, tempDir } from './helpers.ts';

const WORDS = `bwrap: Can't bind mount /oldroot/ on /newroot/: Unable to apply mount flags`;
const env = { PATH: '/usr/bin:/bin' };

function stage(t: TestContext) {
  const work = tempDir(t);
  const options = { cwd: work, replaceEnv: env };
  const sweep = { marker: 'mounts-test', folders: [work] };
  const tries = () => readFileSync(join(work, 'tries'), 'utf8').length;
  const go = (script: string) => runStage(['/bin/sh', '-c', script], options, sweep);
  const inside = (script: string) => runStage(sandboxed(['/bin/sh', '-c', script], { writable: [work] }), options, sweep);
  return { work, options, sweep, tries, go, inside };
}

describe('a sandbox that could not be made', { skip: !linux && 'Linux only' }, () => {
  test('made again, twice at most; then a plain sentence where a mount came or went', async (t) => {
    const w = stage(t);
    const fails = (words: string) => `printf x >> tries; echo "${words.replaceAll('"', '\\"')}" >&2; exit 1`;
    const told = /could not be made, as a drive or a mounted folder .* nothing was run; try again \(bwrap: /;
    // Other words each time, or about a mount that is not there any more.
    for (const script of [fails(`${WORDS}: $(wc -c < tries)`), fails(`${WORDS}: remount "/newroot/no/such/mount": Invalid argument`)]) {
      await assert.rejects(w.go(script), told);
      assert.equal(w.tries(), 3);
      rmSync(join(w.work, 'tries'));
    }
    // The same words each time, also about a mount that is there: a fault that stays, told as any other.
    for (const words of [WORDS, `${WORDS}: remount "/newroot/proc": Invalid argument`]) {
      const result = await w.go(fails(words));
      assert.deepEqual([result.exitCode, result.log, w.tries()], [1, `${words}\n`, 3]);
      rmSync(join(w.work, 'tries'));
    }
    const result = await w.go(`printf x >> tries; [ $(wc -c < tries) = 3 ] && exit 0; echo "${WORDS}" >&2; exit 1`);
    assert.equal(result.exitCode, 0);
    assert.equal(w.tries(), 3);
  });

  test('a command that was started is not started again, whatever it prints', async (t) => {
    const w = stage(t);
    const result = await w.inside(`printf x >> tries; echo "${WORDS}" >&2; exit 1`);
    assert.deepEqual([result.exitCode, result.started, w.tries()], [1, true, 1]);
    // It has no way to take the sign back, or to give it for another.
    const open = await w.inside('echo . >&6');
    assert.notEqual(open.exitCode, 0);
  });

  test('a mount that comes and goes: every sandbox is made, or says why not', { skip: process.env.FACTORY_TEST_THROWAWAY !== '1' && 'needs sudo: FACTORY_TEST_THROWAWAY=1' }, async (t) => {
    const w = stage(t);
    const place = join(tempDir(t), 'comes-and-goes');
    const flag = join(w.work, 'mounting');
    mkdirSync(place);
    writeFileSync(flag, '');
    const loop = spawn('sudo', ['-n', 'sh', '-c', 'while [ -e "$1" ]; do mount -t tmpfs none "$2" && umount -l "$2"; done', 'sh', flag, place], { stdio: 'inherit' });
    const ended = once(loop, 'exit');
    // Before the folders are removed, also when the test fails: a folder that is mounted cannot be.
    const stop = async () => { rmSync(flag, { force: true }); await ended; };
    try {
      const command = () => sandboxed(['true'], { writable: [w.work] });
      // The fault is real here: without trying again, one of these fails.
      let faults = 0;
      for (const limit = performance.now() + 60_000; performance.now() < limit && !faults;) {
        const single = await run(command(), w.options);
        if (single.exitCode !== 0) {
          assert.match(single.log, /^bwrap: Can't /);
          faults++;
        }
      }
      assert.ok(faults, 'the mount never got in the way');
      let made = 0;
      let told = 0;
      for (let i = 0; i < 300; i++) {
        try {
          const result = await runStage(command(), w.options, w.sweep);
          if (result.exitCode === 0) made++;
          else {
            // The same words each time and the mount back when they were looked at: given back as it came.
            assert.match(result.log, /^bwrap: Can't /);
            told++;
          }
        } catch (error) {
          assert.match(String(error), /could not be made, as a drive or a mounted folder/);
          told++;
        }
      }
      t.diagnostic(`made ${made}, given up ${told}`);
      assert.ok(existsSync(flag) && made > told);
    } finally {
      await stop();
    }
  });
});
