// Keys on Linux. The states that need a key store use a real GNOME Keyring in a D-Bus session and a home folder
// of the test's own, unlocked with an invented password: never the login one. The others use stand-ins.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { ConnectionsError, createConnections } from '../src/connections/connections.ts';
import { KeyStoreError, openSecretStore } from '../src/connections/secret-store.ts';
import { linux, script, tempDir } from './helpers.ts';
import { keyring } from './keyring.ts';

const KEY = 'sk-FAKE-0123456789';
const OTHER = 'sk-FAKE-abcdefghij';

/** Fails with a sentence that matches, and never with the key in it. */
const says = (what: RegExp, saved = false) => (error: unknown) => {
  assert.ok(error instanceof KeyStoreError, String(error));
  assert.match(error.message, what);
  assert.doesNotMatch(error.message, /FAKE/);
  assert.equal(error.saved, saved);
  return true;
};

test('not installed: the package is named, and nothing is called saved or removed', async (t) => {
  const store = openSecretStore({ secretTool: join(tempDir(t), 'secret-tool'), cwd: '/' });
  for (const act of [() => store.read('openai'), () => store.has('openai'), () => store.save('openai', KEY), () => store.remove('openai')]) {
    await assert.rejects(act, says(/install the package libsecret-tools/));
  }
});

test('a tool that says all went well is not believed: every change is read back', async (t) => {
  const folder = tempDir(t);
  const log = join(folder, 'log');
  // Success for everything; `search` finds what the file `saved` says.
  const tool = script(join(folder, 'secret-tool'), `#!/bin/sh\necho "$@" >> '${log}'\ncat > /dev/null\n[ "$1" = search ] && cat '${folder}/saved' 2>/dev/null\nexit 0\n`);
  const store = openSecretStore({ secretTool: tool, cwd: folder });
  await assert.rejects(() => store.save('openai', KEY), says(/could not be saved/));
  script(join(folder, 'saved'), `[/1]\nlabel = x\nsecret = ${OTHER}\n`);
  await assert.rejects(() => store.save('openai', KEY), says(/could not be saved/));
  await assert.rejects(() => store.remove('openai'), says(/could not be removed/));
  await store.save('openai', OTHER);
  script(join(folder, 'saved'), '[/1]\nlabel = x\n');
  await assert.rejects(() => store.remove('openai'), says(/locked/, true));
  assert.doesNotMatch(readFileSync(log, 'utf8'), /FAKE/, 'the key is in no argument');
  assert.match(readFileSync(log, 'utf8'), /^store --label=Hyperfactory: openai API key service factory-app provider openai$/m);
});

describe('with GNOME Keyring', { skip: !linux && 'Linux only' }, () => {
  test('save, read and remove, each provider its own', async (t) => {
    const { store } = await keyring(t);
    assert.deepEqual([await store.has('openai'), await store.read('openai')], [false, null]);
    await store.remove('openai');
    await store.save('openai', OTHER);
    await store.save('openai', KEY);
    assert.deepEqual([await store.has('openai'), await store.read('openai'), await store.read('anthropic')], [true, KEY, null]);
    await store.remove('openai');
    assert.equal(await store.read('openai'), null);
  });

  test('two items for one provider: refused, not guessed; removing takes both', async (t) => {
    const { env, store } = await keyring(t);
    await store.save('openai', KEY);
    execFileSync('/usr/bin/secret-tool', ['store', '--label=another', 'service', 'factory-app', 'provider', 'openai', 'by', 'someone'], { env, input: OTHER });
    for (const act of [() => store.read('openai'), () => store.has('openai'), () => store.save('openai', KEY)]) await assert.rejects(act, says(/more than one key/, true));
    await store.remove('openai');
    assert.equal(await store.read('openai'), null);
  });

  test('a locked store never looks like no key, and nothing is called saved or removed', async (t) => {
    const { home, lock, store } = await keyring(t);
    await store.save('openai', KEY);
    lock();
    for (const act of [() => store.read('openai'), () => store.has('openai'), () => store.remove('openai')]) await assert.rejects(act, says(/locked/, true));
    await assert.rejects(() => store.save('openai', OTHER), says(/locked/, true));
    await assert.rejects(() => store.save('anthropic', KEY), says(/locked/));
    const connections = createConnections({ dataDir: join(home, 'data-of-ours'), home, path: '' });
    const openai = (await connections.list()).providers.find((p) => p.id === 'openai')!;
    assert.deepEqual([openai.hasKey, /locked/.test(openai.problem!)], [true, true]);
    await assert.rejects(() => connections.deleteKey('openai'), (error) => error instanceof ConnectionsError && error.status === 409 && /locked/.test(error.message));
  });

  test('no key store to reach: said so, not "no key"', async (t) => {
    const { home, store } = await keyring(t);
    process.env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${join(home, 'nobody')}`;
    for (const act of [() => store.read('openai'), () => store.save('openai', KEY), () => store.remove('openai')]) await assert.rejects(act, says(/No key store answers/));
    const connections = createConnections({ dataDir: join(home, 'data-of-ours'), home, path: '' });
    for (const provider of (await connections.list()).providers) assert.match(provider.problem!, /No key store answers/);
  });
});
