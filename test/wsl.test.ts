// On the Windows Subsystem for Linux (our own system there) AI tools stay refused: no key or sign-in is put there.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createConnections } from '../src/connections/connections.ts';
import { writeSelection } from '../src/connections/selection.ts';
import { createPaperclip } from '../src/paperclip/paperclip.ts';
import { tempDir } from './helpers.ts';

const SENTENCE = 'AI tools do not work on Windows yet.';

test('on Windows no AI tool is chosen, given a key, installed, signed in or run', async (t) => {
  const dataDir = tempDir(t);
  const connections = createConnections({ dataDir, home: dataDir, path: '', wsl: true });
  const list = await connections.list();
  for (const tool of list.tools.filter((tool) => tool.id !== 'demo')) {
    assert.deepEqual([tool.signIn, tool.detail], ['unsupported', SENTENCE], tool.id);
  }
  assert.ok(list.providers.every((provider) => !provider.hasKey));
  const refused = { status: 409, message: SENTENCE };
  await assert.rejects(connections.select({ tool: 'claude', auth: 'own', provider: null, model: null }), refused);
  await assert.rejects(connections.saveKey('anthropic', 'sk-0123456789'), refused);
  await assert.rejects(connections.install('claude'), refused);
  await assert.rejects(connections.signIn('claude'), refused);

  // A choice that is already in the data folder runs nothing either.
  writeSelection(dataDir, { tool: 'claude', auth: 'own', provider: null, model: null });
  const input = { run: { title: 'a', description: 'b', feedback: null }, worktreePath: dataDir, diff: '' } as never;
  const worker = connections.worker().pin();
  const signal = AbortSignal.timeout(10_000);
  assert.equal((await worker.build(input, signal)).log, SENTENCE);
  assert.equal((await worker.review(input, signal)).output, SENTENCE);
});

test('on Windows Paperclip is not turned on', (t) => {
  const paperclip = createPaperclip({ dataDir: tempDir(t), engine: { subscribe: () => () => {} } as never, store: {} as never, wsl: true });
  assert.throws(() => paperclip.on(), { status: 409, message: 'Paperclip does not work on Windows yet.' });
});
