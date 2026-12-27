// Codex with its own sign-in in its sandbox. It is renewed outside before each stage, and only read inside.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, eventually, linux, mac, put } from './helpers.ts';
import { seenIn, workshop } from './tools.ts';

const signInFile = '.codex/auth.json';

describe('codex with its own sign-in', { skip: !linux && !mac && 'macOS and Linux only' }, () => {
  test('renewed before each stage; inside, that one file to read, and no renewing', async (t) => {
    const w = workshop(t);
    put(w.home, { [signInFile]: 'SIGN-IN', '.codex/config.toml': 'MINE' });
    await w.choose('codex');
    const file = join(w.home, signInFile);
    // Every way to change the user's file from inside; CODEX_HOME's other files are the stage's own.
    const code = [
      `fs.writeFileSync(env.CODEX_HOME + '/auth.json', 'EVIL')`,
      `fs.writeFileSync(${JSON.stringify(file)}, 'EVIL')`,
      `fs.rmSync(${JSON.stringify(file)})`,
      `if (env.CODEX_REFRESH_TOKEN_URL_OVERRIDE !== 'http://127.0.0.1:9/') throw 1`,
      `fs.readFileSync(env.CODEX_HOME + '/config.toml')`,
    ];
    w.behave({ code, read: [join(w.home, '.codex/config.toml'), file] });
    let inode = statSync(file).ino;
    for (const stage of ['build', 'review'] as const) {
      const got = await w[stage]();
      assert.equal(got.exitCode, 0, JSON.stringify(got));
      const seen = seenIn('output' in got ? got.output : got.log);
      assert.equal(seen.signIn, 'SIGN-IN');
      // macOS reads it where it is.
      assert.deepEqual([seen.done, seen.read], [[code[3]], mac ? [file] : []]);
      assert.equal(got.use!.billing, 'plan');
      assert.notEqual(statSync(file).ino, inode, `renewed before the ${stage}`);
      inode = statSync(file).ino;
      assert.equal(readFileSync(file, 'utf8'), 'SIGN-IN');
    }
    const started = readFileSync(join(w.bin, 'app.log'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.argv);
    assert.equal(started.length, 2);
    for (const { cwd, env } of started) {
      assert.ok(cwd.startsWith(join(w.dataDir, 'state/codex/stage-')), 'not in the copy');
      assert.ok(!env.includes('CODEX_REFRESH_TOKEN_URL_OVERRIDE'), 'outside it renews for real');
    }
    assert.equal(existsSync(join(w.work, '.codex')), false);
  });

  test('codex could not save a new sign-in: the stage does not start', async (t) => {
    const w = workshop(t);
    put(w.home, { [signInFile]: 'SIGN-IN' });
    await w.choose('codex');
    w.behave({ make: { 'started.txt': 'x' } });
    chmodSync(join(w.home, signInFile), 0o400);
    for (const got of [await w.build(), await w.review()]) {
      assert.equal(got.exitCode, null);
      assert.match(JSON.stringify(got), /could not save a new sign-in.*nothing was sent/);
    }
    assert.equal(existsSync(join(w.work, 'started.txt')), false);
  });

  test('a sign-in that runs out inside a step: the step fails with a sentence', async (t) => {
    const w = workshop(t);
    put(w.home, { [signInFile]: 'SIGN-IN' });
    await w.choose('codex');
    w.behave({ renew: 'fails', error: 'error sending request for url (http://127.0.0.1:9/)' });
    const got = await w.build();
    assert.equal(got.exitCode, 1);
    assert.match(got.log, /sign-in ran out or was refused during this step. Try again/);
    assert.doesNotMatch(JSON.stringify(got), /example\.com/);
  });

  test('signed in with an API key of its own: it works, the file read only', async (t) => {
    const w = workshop(t);
    put(w.home, { [signInFile]: 'SIGN-IN' });
    await w.choose('codex');
    w.behave({ apiKey: true });
    const got = await w.build();
    assert.equal(got.exitCode, 0, JSON.stringify(got));
    assert.equal(got.use!.billing, 'key');
    assert.equal(seenIn(got.log).signIn, 'SIGN-IN');
  });

  // The words the engine aborts a stage with. A renewal that is cut may lose the new token.
  for (const why of ['cancel', 'timeout']) test(`${why} during a renewal: codex goes on and saves`, async (t) => {
    const w = workshop(t);
    put(w.home, { [signInFile]: 'SIGN-IN' });
    await w.choose('codex');
    w.behave({ renewHeld: true });
    const release = () => put(w.bin, { 'renew.go': '' });
    cleanup(t, release);
    const noted = () => (existsSync(join(w.bin, 'app.log')) ? readFileSync(join(w.bin, 'app.log'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
    const inode = statSync(join(w.home, signInFile)).ino;
    const stage = new AbortController();
    const over = w.build(stage.signal).then(() => 'built', () => 'stopped');
    await eventually('codex asked', 60_000, () => noted().some((entry) => entry.asked));
    stage.abort(why);
    await sleep(1500);
    assert.doesNotThrow(() => process.kill(noted()[0].pid, 0), 'codex goes on');
    release();
    assert.equal(await over, 'stopped');
    assert.ok(noted().some((entry) => entry.end));
    assert.notEqual(statSync(join(w.home, signInFile)).ino, inode, 'saved');
  });

  test('a link to the file is followed; with a key of ours nothing is renewed or shown', async (t) => {
    const w = workshop(t, { keychain: true });
    put(w.home, { 'moved/auth.json': 'MOVED' });
    w.env({ CODEX_HOME: join(w.home, 'moved') });
    await w.choose('codex');
    assert.equal(seenIn((await w.build()).log).signIn, 'MOVED');
    await w.connections.saveKey('openai', 'sk-FAKE-0123456789');
    await w.withKey('codex', 'openai');
    const before = readFileSync(join(w.bin, 'app.log'), 'utf8');
    const seen = seenIn((await w.build()).log);
    assert.equal(seen.signIn, null);
    assert.equal(readFileSync(join(w.bin, 'app.log'), 'utf8'), before);
    // On Linux its shell is handed the way out too.
    if (linux) assert.ok(seen.argv.includes('shell_environment_policy.set.HTTPS_PROXY="http://127.0.0.1:3128"'), seen.argv.join(' '));
    if (linux) assert.ok(seen.env.includes('HTTPS_PROXY') && seen.env.includes('https_proxy'));
    assert.ok(!seen.env.includes('CODEX_REFRESH_TOKEN_URL_OVERRIDE'));
  });
});
