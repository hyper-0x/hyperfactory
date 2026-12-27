// The Connections screen's side: finding, installing, signing in, keys. Stand-in tools only (tools.ts).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync, type PathLike } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { createConnections } from '../src/connections/connections.ts';
import { putInPlace, startWork } from '../src/connections/shared-tools.ts';
import { eventually, put, script, mac, tempDir } from './helpers.ts';
import { workshop } from './tools.ts';

const KEY = 'sk-"q\\uo\'te$&-0123456789abcdef';
const SECRET = '0123456789abcdef';
type Shop = ReturnType<typeof workshop>;
const status = async (w: Shop, id: string, connections = w.connections) => (await connections.list()).tools.find((x) => x.id === id)!;
const say = (text: string) => `#!/bin/sh\necho ${text}\n`;

describe('keys', () => {
  test('saving, replacing and deleting; bad ones are refused without repeating them', async (t) => {
    const w = workshop(t, { keychain: true });
    const quiet = (error: Error & { status: number }) => !`${error.message}${error.stack}`.includes(SECRET) && error.status === 400;
    const has = async () => (await w.connections.list()).providers.filter((p) => p.hasKey).map((p) => p.id);
    const saved = () => w.saved('openai');
    assert.deepEqual(await has(), []);
    for (const key of ['12345678', 'deadbeef00', KEY, '~'.repeat(512)]) {
      await w.connections.saveKey('openai', key);
      assert.equal(saved(), key);
    }
    assert.deepEqual(await has(), ['openai']);
    for (const bad of ['', '1234567', 'x'.repeat(513), `${SECRET} space`, `${SECRET}\n`, `${SECRET}\u00e9`, `${SECRET}\0`, `\t${SECRET}`, 12345678, null, undefined, [KEY], {}]) await assert.rejects(w.connections.saveKey('openai', bad), quiet, JSON.stringify(bad));
    for (const provider of ['google', '', null, 'toString', ['openai'], 'openai -w']) {
      await assert.rejects(w.connections.saveKey(provider, KEY), quiet);
      await assert.rejects(w.connections.deleteKey(provider), { status: 400 });
    }
    assert.equal(saved().length, 512, 'the good one is still there');
    await w.connections.deleteKey('openai');
    await w.connections.deleteKey('openai');
    assert.deepEqual(await has(), []);
  });
  test('a keychain that fails gives an error without the key', { skip: !mac && 'secret-store.test.ts has this' }, async (t) => {
    const w = workshop(t);
    // Not a missing keychain file: the real `security` may ask the user about that in a window.
    script(join(w.side, 'security'), '#!/bin/sh\n/bin/cat >&2\necho "failed: $*"\nexit 1\n');
    await assert.rejects(w.connections.saveKey('openai', KEY), (error: Error) => !`${error.message}${error.stack}`.includes(SECRET));
  });
});

describe('finding tools', () => {
  test('status: version, sign-in and billing, without the account', async (t) => {
    const w = workshop(t);
    // A stand-in that a loaded machine starts too slowly counts as unanswered, so ask again.
    const list = async () => {
      let got = await w.connections.list();
      for (let i = 0; i < 5 && got.tools.slice(1).some((x) => x.version === null || x.signIn === 'unknown'); i++) got = await w.connections.list();
      return got;
    };
    const all = await list();
    assert.deepEqual(all.tools.map((x) => [x.id, x.version, x.signIn]), [['demo', null, 'not-needed'], ['claude', 'claude 1.2.3', 'in'], ['codex', 'codex-cli 0.179.0', 'in'], ['opencode', 'opencode 1.2.3', 'not-needed'], ['pi', 'pi 1.2.3', 'not-needed']]);
    assert.deepEqual(all.tools.slice(0, 3).map((x) => x.billing), ['none', 'plan', 'plan']);
    const detail = (id: string) => all.tools.find((x) => x.id === id)!.detail ?? '';
    for (const id of ['opencode', 'pi']) assert.ok(detail(id), id);
    for (const word of [/internet/, /sign-in/, /key/, /environment/, /process/]) assert.match(detail('codex'), word, 'the known limits of codex');
    assert.deepEqual(all.tools.map((x) => x.providers), [[], [], ['openai'], ['anthropic', 'openai', 'openrouter'], ['anthropic', 'openai', 'openrouter']]);
    assert.equal(all.tools.find((x) => x.id === 'claude')!.install, null);
    w.behave({ signedOut: true });
    const out = await list();
    assert.deepEqual(out.tools.filter((x) => ['claude', 'codex'].includes(x.id)).map((x) => x.signIn), ['out', 'out']);
    assert.doesNotMatch(JSON.stringify([all, out]), /someone@example|org-1/);
  });
  test('slow or failing is found, with version null', async (t) => {
    const w = workshop(t, { tools: ['claude', 'codex'] });
    script(join(w.bin, 'opencode'), '#!/bin/sh\nexec /bin/sleep 60\n');
    script(join(w.bin, 'pi'), '#!/bin/sh\necho broken 1.0; exit 1\n');
    const began = performance.now();
    const { tools } = await w.connections.list();
    assert.ok(performance.now() - began < 20_000);
    assert.deepEqual(tools.filter((x) => ['opencode', 'pi'].includes(x.id)).map((x) => [x.path, x.version]), [[join(w.bin, 'opencode'), null], [join(w.bin, 'pi'), null]]);
  });
  test('PATH first, then the home folder, then our own; only what can be run', async (t) => {
    const w = workshop(t, { tools: ['claude', 'codex', 'opencode'] });
    assert.equal((await status(w, 'pi')).path, null);
    put(w.bin, { pi: say('not executable') });
    mkdirSync(join(w.home, '.opencode/bin/pi'), { recursive: true });
    assert.equal((await status(w, 'pi')).path, null);
    for (const [name, path] of [['ours', join(w.dataDir, 'tools/pi/node_modules/.bin/pi')], ['opencode folder', join(w.home, '.opencode/bin/pi')], ['home', join(w.home, '.local/bin/pi')], ['path', join(w.bin, 'pi')]] as const) {
      rmSync(path, { recursive: true, force: true });
      script(path, say(name));
      assert.deepEqual([(await status(w, 'pi')).path, (await status(w, 'pi')).version], [path, name]);
    }
  });
});

describe('codex with its own sign-in, in a version we have not tried', () => {
  test('said under Connections with the button to install ours, which then does the sign-in; a key uses theirs', async (t) => {
    const w = workshop(t, { keychain: true });
    w.behave({ codexVersion: '0.180.0' });
    await w.choose('codex');
    const before = await status(w, 'codex');
    assert.equal(before.path, join(w.bin, 'codex'));
    assert.equal(before.install!.offered, true);
    assert.match(before.detail!, /Hyperfactory uses Codex 0\.179\.0 for your sign-in\. Install it here; your own Codex stays as it is\./);
    assert.match(JSON.stringify(await w.build()), /Install it on the Connections screen/);

    const ours = join(w.dataDir, 'tools/codex/node_modules/.bin/codex');
    put(w.side, { 'npm.json': JSON.stringify({ bins: ['node_modules/.bin/codex'], program: '#!/bin/sh\necho codex-cli 0.179.0\n' }), 'npm.go': '' });
    const done = new Promise<void>((resolve) => { const off = w.connections.subscribe(() => { off(); resolve(); }); });
    await w.connections.install('codex');
    await done;
    const after = await status(w, 'codex');
    assert.deepEqual([after.path, after.version, after.install!.offered, after.install!.error], [ours, 'codex-cli 0.179.0', false, null]);
    assert.doesNotMatch(after.detail!, /Install it here/);
    await assert.rejects(w.connections.install('codex'), { status: 409 });

    await w.connections.saveKey('openai', 'sk-FAKE-0123456789');
    await w.withKey('codex', 'openai');
    assert.equal((await w.build()).use!.version, 'codex-cli 0.180.0');
  });

  test('an older copy of ours in the shared folder is found, and Install replaces it for every project', async (t) => {
    const w = workshop(t, { keychain: true });
    w.behave({ codexVersion: '0.180.0' });
    const tools = join(w.home, 'shared');
    const ours = join(tools, 'codex/node_modules/.bin/codex');
    script(ours, '#!/bin/sh\necho codex-cli 0.178.0\n');
    put(tools, { 'codex/node_modules/@openai/codex/package.json': '{"version":"0.178.0"}' });
    const [a, b] = ['one', 'two'].map((name) => createConnections({ dataDir: join(w.home, name), tools, home: w.home, path: `${w.bin}:/usr/bin:/bin`, keychain: w.keychain, programs: { npm: join(w.side, 'npm'), secretTool: join(w.side, 'secret-tool') } })) as [Shop['connections'], Shop['connections']];
    await a.select({ tool: 'codex', auth: 'own', provider: null, model: null });
    const before = await status(w, 'codex', a);
    assert.deepEqual([before.path, before.version, before.install!.offered], [ours, 'codex-cli 0.178.0', true]);

    put(w.side, { 'npm.json': JSON.stringify({ bins: ['node_modules/.bin/codex'], program: '#!/bin/sh\necho codex-cli 0.179.0\n' }), 'npm.go': '' });
    const done = new Promise<void>((resolve) => { const off = a.subscribe(() => { off(); resolve(); }); });
    await a.install('codex');
    await done;
    for (const connections of [a, b]) {
      const after = await status(w, 'codex', connections);
      assert.deepEqual([after.path, after.version, after.install!.offered, after.install!.error], [ours, 'codex-cli 0.179.0', false, null]);
    }
  });

  test('replacing stopped between its steps leaves a whole copy, the old one or the new', async (t) => {
    const tools = tempDir(t);
    const [folder, from] = [join(tools, 'codex'), join(tools, 'codex.tmp-new')];
    const lay = () => { put(folder, { 'a/b': 'old' }); put(from, { 'a/b': 'new' }); };
    const read = () => readFileSync(join(folder, 'a/b'), 'utf8');
    const aside = () => readdirSync(tools).filter((name) => name.startsWith('codex.tmp-replaced-'));

    lay();
    const failing = async (source: PathLike, target: PathLike) => {
      if (source === from) throw new Error('no room');
      await rename(source, target);
    };
    await assert.rejects(putInPlace(from, folder, () => false, undefined, { rename: failing, rm }), /no room/);
    assert.deepEqual([read(), aside()], ['old', []]);

    // Killed before the old one is deleted: nothing after that step runs.
    lay();
    let reached = false;
    void putInPlace(from, folder, () => false, undefined, { rename, rm: () => { reached = true; return new Promise<void>(() => {}); } });
    await eventually('it gets to the deleting', 10_000, () => reached);
    assert.deepEqual([read(), aside().length], ['new', 1]);
    (await startWork(tools, 'codex'))();
    assert.deepEqual([read(), aside()], ['new', []]);
  });

  test('a version that takes too long once is asked again; one that never says it is named so', async (t) => {
    const w = workshop(t);
    await w.choose('codex');
    // Slower than the limit the first time only.
    script(join(w.bin, 'codex'), '#!/bin/sh\nif [ ! -e "$0.slow" ]; then : > "$0.slow"; exec sleep 30; fi\necho codex-cli 0.179.0\n');
    assert.equal((await status(w, 'codex')).version, 'codex-cli 0.179.0');
    script(join(w.bin, 'codex'), '#!/bin/sh\nexit 1\n');
    assert.match((await status(w, 'codex')).detail!, /Codex did not say its version\./);
    assert.match(JSON.stringify(await w.build()), /did not say its version, so it was not run/);
  });

  test('their own tested version: nothing to install', async (t) => {
    const w = workshop(t);
    const codex = await status(w, 'codex');
    assert.equal(codex.install!.offered, false);
    await assert.rejects(w.connections.install('codex'), { status: 409 });
  });
});

describe('installing', () => {
  const calls = (w: Shop) => w.log('npm.log').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { argv: string[]; env: string[] });
  const tell = (w: Shop, value: object) => put(w.side, { 'npm.json': JSON.stringify({ bins: [], ...value }) });
  const go = (w: Shop) => put(w.side, { 'npm.go': '' });
  const ended = (connections: Shop['connections']) => new Promise<void>((resolve) => { const off = connections.subscribe(() => { off(); resolve(); }); });
  const install = async (w: Shop, id: string, connections = w.connections) => { const done = ended(connections); await connections.install(id); await done; return status(w, id, connections); };
  async function unpacked(w: Shop) { while (!existsSync(join(w.side, 'npm.unpacked'))) await new Promise((resolve) => setTimeout(resolve, 20)); }

  test('one exact version, no install scripts, inside the data folder, never twice, found only at the end', async (t) => {
    const w = workshop(t, { tools: ['claude', 'codex', 'opencode'] });
    w.env({ OPENAI_API_KEY: 'shell-key' });
    tell(w, { bins: ['node_modules/.bin/pi'] });
    const before = (await status(w, 'pi')).install!;
    assert.equal(before.folder, join(w.dataDir, 'tools/pi'));
    const done = ended(w.connections);
    const both = await Promise.allSettled([w.connections.install('pi'), w.connections.install('pi')]);
    assert.deepEqual(both.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
    await unpacked(w);
    const during = await status(w, 'pi');
    assert.deepEqual([during.path, during.install!.running], [null, true], 'half an install is not a tool');
    await assert.rejects(w.connections.install('pi'), { status: 409 });
    go(w);
    await done;
    const pi = await status(w, 'pi');
    assert.deepEqual([pi.path, pi.version, pi.install!.running, pi.install!.error], [join(w.dataDir, 'tools/pi/node_modules/.bin/pi'), 'own 9.9', false, null]);
    await assert.rejects(w.connections.install('pi'), { status: 409 });
    const [call, ...more] = calls(w);
    assert.deepEqual(more, []);
    const { argv, env } = call!;
    const prefix = argv[argv.indexOf('--prefix') + 1]!;
    assert.equal(argv[0], 'install');
    assert.ok(prefix.startsWith(join(w.dataDir, 'tools/')) && !prefix.includes('..'), prefix);
    assert.ok(argv.includes('--ignore-scripts'));
    assert.ok(!argv.includes('-g') && !argv.includes('--global'));
    assert.deepEqual(argv.filter((x) => !x.startsWith('-') && x !== 'install' && x !== prefix), [`${before.package}@${before.version}`]);
    assert.ok(!env.includes('OPENAI_API_KEY'));
  });
  test('a failure shows its last lines, and can be tried again', async (t) => {
    const w = workshop(t, { tools: ['claude', 'opencode', 'pi'] });
    go(w);
    tell(w, { fail: 'THE REASON', bins: ['node_modules/.bin/codex'] });
    const failed = await install(w, 'codex');
    assert.equal(failed.path, null);
    assert.match(failed.install!.error!, /THE REASON/);
    assert.ok(failed.install!.error!.length < 5000);
    tell(w, { bins: ['node_modules/.bin/codex'] });
    const second = await install(w, 'codex');
    assert.deepEqual([second.install!.error, second.version], [null, 'own 9.9']);
  });
  test('npm says it worked but the program does not start, or is not there: an error, not found, can be tried again', async (t) => {
    const w = workshop(t, { tools: ['claude', 'opencode', 'pi'] });
    go(w);
    for (const half of [{ bins: ['node_modules/.bin/codex'], program: '#!/bin/sh\necho Missing optional dependency >&2; exit 1\n' }, { bins: [] }]) {
      tell(w, half);
      const codex = await install(w, 'codex');
      assert.equal(codex.path, null);
      assert.ok(codex.install!.error);
    }
    tell(w, { bins: ['node_modules/.bin/codex'] });
    assert.equal((await install(w, 'codex')).version, 'own 9.9');
  });
  test('two projects, one tools folder: neither deletes the running install of the other, and both succeed', async (t) => {
    const w = workshop(t, { tools: ['claude', 'codex', 'opencode'] });
    tell(w, { bins: ['node_modules/.bin/pi'] });
    const tools = join(w.home, 'shared');
    const [a, b] = ['one', 'two'].map((name) => createConnections({ dataDir: join(w.home, name), tools, home: w.home, path: `${w.bin}:/usr/bin:/bin`, keychain: w.keychain, programs: { npm: join(w.side, 'npm'), secretTool: join(w.side, 'secret-tool') } })) as [Shop['connections'], Shop['connections']];
    const temporary = () => readdirSync(tools).filter((name) => name.startsWith('pi.tmp-'));
    const ends = [ended(a), ended(b)];
    await a.install('pi');
    await unpacked(w);
    const first = temporary();
    await b.install('pi');
    await eventually('both are at it', 20_000, () => calls(w).length === 2);
    assert.ok(temporary().includes(first[0]!), "the other's running install was deleted");
    go(w);
    await Promise.all(ends);
    for (const connections of [a, b]) {
      const pi = await status(w, 'pi', connections);
      assert.deepEqual([pi.path, pi.install!.error, pi.install!.folder], [join(tools, 'pi/node_modules/.bin/pi'), null, join(tools, 'pi')]);
    }
    await eventually('nothing is left beside it', 20_000, () => temporary().length === 0);
  });
  test('interrupted: the next start does not find it, and installs it', async (t) => {
    const w = workshop(t, { tools: ['claude', 'codex', 'opencode'] });
    tell(w, { bins: ['node_modules/.bin/pi'] });
    const first = ended(w.connections);
    await w.connections.install('pi');
    await unpacked(w);
    // The factory is gone at this moment; a new one starts on the same data folder.
    const next = w.connect();
    const found = await status(w, 'pi', next);
    assert.deepEqual([found.path, found.install!.running], [null, false]);
    go(w);
    await first;
    rmSync(join(w.dataDir, 'tools/pi'), { recursive: true, force: true });
    assert.equal((await install(w, 'pi', next)).version, 'own 9.9');
  });
  test('claude, a tool that is found and an unknown one are refused', async (t) => {
    const w = workshop(t);
    await assert.rejects(w.connections.install('claude'));
    await assert.rejects(w.connections.install('pi'), { status: 409 });
    for (const id of ['demo', 'x', '__proto__', null, ['pi']]) await assert.rejects(w.connections.install(id), { status: 400 });
    assert.deepEqual(calls(w), []);
  });
});

test('signing in opens the maker\'s own command, unchanged, also from an odd folder; opencode and pi have none', { skip: !mac && 'signin.test.ts has the terminals of Linux' }, async (t) => {
  const w = workshop(t, { folder: 'it\'s "b" $HOME `x`' });
  for (const [tool, args] of [['claude', ['auth', 'login']], ['codex', ['login']]] as const) {
    script(join(w.bin, tool), '#!/bin/sh\necho "RAN $0"\nfor a in "$@"; do echo "$a"; done\n');
    await w.connections.signIn(tool);
    const file = w.log('open.log').trimEnd().split('\n').at(-1)!;
    assert.ok(file.endsWith('.command') && file.startsWith(w.dataDir), file);
    assert.equal(execFileSync(file, { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } }), [`RAN ${join(w.bin, tool)}`, ...args, ''].join('\n'));
  }
  for (const id of ['opencode', 'pi', 'demo']) await assert.rejects(w.connections.signIn(id), { status: 400 });
  assert.equal(w.log('open.log').trimEnd().split('\n').length, 2);
});

test('the selection is kept for the next start, and a refused one changes nothing', async (t) => {
  const w = workshop(t);
  const good = { tool: 'codex', auth: 'key', provider: 'openai', model: null };
  assert.deepEqual((await w.connections.select(good)).selected, good);
  let told = 0;
  w.connections.subscribe(() => { told++; });
  for (const bad of [null, {}, { ...good, provider: 'anthropic' }, { tool: 'pi', auth: 'own', provider: null, model: null }]) await assert.rejects(w.connections.select(bad), { status: 400 });
  assert.equal(told, 0);
  assert.deepEqual((await w.connect().list()).selected, good);
  writeFileSync(join(w.dataDir, 'connections.json'), 'broken');
  assert.equal((await w.connections.list()).selected, null);
});
