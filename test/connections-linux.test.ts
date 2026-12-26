import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Run } from '../src/contract.ts';
import { ConnectionsError, createConnections } from '../src/connections/connections.ts';
import { linux, put, script, tempDir } from './helpers.ts';

test('on Linux the AI tools are shown as not supported and refused, no key store is asked, and the demo tool can be chosen', { skip: !linux && 'Linux only' }, async (t) => {
  const root = tempDir(t);
  const [bin, log] = [join(root, 'bin'), join(root, 'ran')];
  // Every program that could be asked notes that it ran.
  for (const name of ['claude', 'codex', 'opencode', 'pi', 'security', 'open', 'npm']) script(join(bin, name), `#!/bin/sh\necho "$0" >> '${log}'\necho 1.0\n`);
  const own = { programs: { security: join(bin, 'security'), open: join(bin, 'open'), npm: join(bin, 'npm') } };
  const connections = createConnections({ dataDir: join(root, 'data'), home: root, path: bin, ...own });
  const list = await connections.list();
  assert.deepEqual(list.tools.map((tool) => tool.id), ['demo', 'claude', 'codex', 'opencode', 'pi']);
  for (const tool of list.tools.slice(1)) assert.deepEqual([tool.signIn, tool.detail, tool.path, tool.install, tool.providers], ['unsupported', 'Works on macOS only for now.', null, null, []]);
  assert.ok(list.providers.every((provider) => !provider.hasKey));
  const refused = (error: unknown) => error instanceof ConnectionsError && error.status === 409 && /macOS only/.test(error.message);
  const claude = { tool: 'claude', auth: 'own', provider: null, model: null };
  for (const act of [() => connections.select(claude), () => connections.select({ tool: 'pi', auth: 'key', provider: 'openai', model: 'm' }), () => connections.saveKey('openai', 'sk-FAKE-1234'), () => connections.deleteKey('openai'), () => connections.install('pi'), () => connections.signIn('claude')]) await assert.rejects(act, refused);
  // Chosen elsewhere, say by a data folder that came from a Mac.
  put(root, { 'data/connections.json': JSON.stringify(claude) });
  const run = { title: 'x', description: '', feedback: null } as Run;
  const built = await connections.worker().pin().build({ run, worktreePath: root }, new AbortController().signal);
  assert.equal(built.exitCode, null);
  assert.match(built.log, /macOS only/);
  assert.equal((await connections.select({ tool: 'demo', auth: 'none', provider: null, model: null })).selected?.tool, 'demo');
  assert.equal(existsSync(log), false, 'nothing ran');
});
