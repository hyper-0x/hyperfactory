import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConnectionsError } from '../src/connections/connections.ts';
import { linux, put } from './helpers.ts';
import { seenIn, workshop } from './tools.ts';

test('on Linux codex has no sign-in of its own: said where it is shown, chosen, signed in and run', { skip: !linux && 'Linux only' }, async (t) => {
  const w = workshop(t, { keychain: true });
  const why = /Codex on Linux works with an OpenAI API key only for now/;
  const codex = (await w.connections.list()).tools.find((tool) => tool.id === 'codex')!;
  assert.deepEqual([codex.signIn, codex.providers], ['not-needed', ['openai']]);
  assert.match(codex.detail!, why);
  const refused = (error: unknown) => error instanceof ConnectionsError && error.status === 409 && why.test(error.message);
  const own = { tool: 'codex', auth: 'own', provider: null, model: null };
  await assert.rejects(w.connections.select(own), refused);
  await assert.rejects(w.connections.signIn('codex'), refused);
  // Chosen elsewhere, say by a data folder that came from a Mac.
  put(w.dataDir, { 'connections.json': JSON.stringify(own) });
  put(w.home, { '.codex/auth.json': 'SIGN-IN' });
  const built = await w.build();
  assert.equal(built.exitCode, null);
  assert.match(built.log, why);
  await w.connections.saveKey('openai', 'sk-FAKE-0123456789');
  await w.withKey('codex', 'openai');
  const seen = seenIn((await w.build()).log);
  assert.equal(seen.signIn, null);
  // Its shell is handed the way out too.
  assert.ok(seen.argv.includes('shell_environment_policy.set.HTTPS_PROXY="http://127.0.0.1:3128"'), seen.argv.join(' '));
  assert.ok(seen.env.includes('HTTPS_PROXY') && seen.env.includes('https_proxy'));
});
