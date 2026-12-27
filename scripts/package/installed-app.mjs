// Drives the service that the installed application started, for check-linux.sh: one action over its API.
//   node installed-app.mjs <url> <token> <action> [...]
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const [url, token, action, ...rest] = process.argv.slice(2);
setTimeout(() => { console.error(`${action}: took longer than 2 minutes`); process.exit(1); }, 120_000).unref();

async function ask(path, body) {
  const reply = await fetch(`${url}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  return { status: reply.status, body: await reply.json() };
}
async function api(path, body) {
  const reply = await ask(path, body);
  assert.ok(reply.status < 300, `${path}: ${reply.status} ${JSON.stringify(reply.body)}`);
  return reply.body;
}
const anthropic = (connections) => {
  const { hasKey, problem } = connections.providers.find((p) => p.id === 'anthropic');
  return { hasKey, problem };
};
const run = async (id) => (await api(`/api/runs/${id}`)).run;
async function until(id, ...states) {
  for (;;) {
    const now = await run(id);
    if (states.includes(now.state)) return now;
    assert.notEqual(now.state, 'NEEDS_ATTENTION', `the run needs attention: ${now.reason}\n${JSON.stringify(now)}`);
    await sleep(200);
  }
}
const start = async () => (await api('/api/runs', { title: 'Check the installed application', description: '' })).run.id;

const actions = {
  'key-save': async (key) => assert.deepEqual(anthropic(await api('/api/connections/keys', { provider: 'anthropic', key })), { hasKey: true, problem: undefined }),
  'key-saved': async () => assert.deepEqual(anthropic(await api('/api/connections')), { hasKey: true, problem: undefined }),
  'key-remove': async () => assert.deepEqual(anthropic(await api('/api/connections/keys/delete', { provider: 'anthropic' })), { hasKey: false, problem: undefined }),
  'key-refused': async (key) => {
    const reply = await ask('/api/connections/keys', { provider: 'anthropic', key });
    assert.equal(reply.status, 409, JSON.stringify(reply.body));
    assert.match(reply.body.error, /^No key store answers\. /);
    console.log(reply.body.error);
  },
  'use-pi': () => api('/api/connections/select', { tool: 'pi', auth: 'key', provider: 'anthropic', model: 'invented-model' }),
  // Prints the id and the commit of a run that waits for approval.
  start: async () => {
    const now = await until(await start(), 'AWAITING_APPROVAL');
    console.log(now.id, now.headSha);
  },
  // How a new run ends, whatever way that is.
  try: async () => {
    const id = await start();
    let now = await run(id);
    for (; !['AWAITING_APPROVAL', 'NEEDS_ATTENTION'].includes(now.state); now = await run(id)) await sleep(200);
    console.log(now.state, now.reason ?? '');
  },
  state: async (id) => console.log((await run(id)).state),
  approve: async (id, sha) => {
    await api(`/api/runs/${id}/actions`, { type: 'approve', sha });
    await until(id, 'DONE');
  },
};
await actions[action](...rest);
