// Temporary: two real services that share one folder of programs, with real installs of Paperclip.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { initRepo, makeConfig } from '../test/helpers.ts';

console.log('node', process.version, process.execPath, 'npm', execFileSync(join(dirname(process.execPath), 'npm'), ['--version'], { encoding: 'utf8', env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` } }).trim());
const root = mkdtempSync(join(process.env.PC_DIR ?? process.env.RUNNER_TEMP, 'pc-'));
// Laid out as the app does it, spaces in the path included.
const appData = join(root, 'Library', 'Application Support', 'app');
const tools = join(appData, 'tools');
const app = join(tools, 'paperclip');
const repo = initRepo(join(root, 'project'));

async function service(name) {
  const data = join(appData, 'projects', `${name}-0123456789ab`, 'data');
  mkdirSync(data, { recursive: true });
  const config = join(dirname(data), 'config.json');
  writeFileSync(config, JSON.stringify(makeConfig(repo)));
  const child = spawn(process.execPath, ['src/main.ts'], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, FACTORY_CONFIG: config, FACTORY_DATA: data, FACTORY_TOOLS: tools, PORT: '0' },
  });
  const [line] = await Promise.race([
    new Promise((done) => createInterface({ input: child.stdout }).once('line', (l) => done([l]))),
    new Promise((_, fail) => child.once('exit', (code) => fail(new Error(`service ${name} ended with ${code}`)))),
  ]);
  const { url, token } = JSON.parse(line);
  const call = async (path, body) => {
    const reply = await fetch(url + path, { method: body ? 'POST' : 'GET', body: body && '{}', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
    return { status: reply.status, json: await reply.json() };
  };
  const post = async (path) => {
    const reply = await call(path, true);
    console.log(name, path, reply.status, JSON.stringify(reply.json));
    return reply;
  };
  return { name, data, child, post, status: async () => (await call('/api/paperclip')).json };
}

const temporary = () => (existsSync(tools) ? readdirSync(tools).filter((n) => n.startsWith('paperclip.tmp-')) : []);
const used = () => { const s = statfsSync(root); return (s.blocks - s.bfree) * s.bsize; };
const size = (path) => execFileSync('du', ['-sm', path], { encoding: 'utf8' }).split('\t')[0];
const processes = () => execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(appData) && !l.includes('pc-real'));

async function installed(...services) {
  const before = used();
  let peak = before;
  const began = Date.now();
  const replies = await Promise.all(services.map((s) => s.post('/api/paperclip/install')));
  assert.deepEqual(replies.map((r) => r.status), services.map(() => 202));
  for (;;) {
    const all = await Promise.all(services.map((s) => s.status()));
    for (const one of all) assert.ok(!one.install?.error, one.install?.error);
    peak = Math.max(peak, used());
    if (all.every((one) => one.install === null) && temporary().length === 0) break;
    assert.ok(all.some((one) => one.install === null || one.install.running), 'neither installing nor installed');
    await sleep(1000);
  }
  for (const s of services) assert.equal((await s.post('/api/paperclip/install/cancel')).status, 409, `${s.name} still installing`);
  console.log(services.length, 'installing: seconds', (Date.now() - began) / 1000, 'peak MB', Math.round((peak - before) / 1e6), 'program MB', size(app), 'tools', readdirSync(tools));
}

async function on(s) {
  const began = Date.now();
  assert.equal((await s.post('/api/paperclip/on')).status, 202);
  let status;
  while ((status = await s.status()).state === 'starting') await sleep(500);
  console.log(s.name, 'start seconds', (Date.now() - began) / 1000, JSON.stringify(status));
  assert.equal(status.state, 'on');
  const health = await (await fetch(`${status.url}/api/health`)).json();
  const companies = await (await fetch(`${status.url}/api/companies`)).json();
  console.log(s.name, 'health', health.status, health.version, 'page', (await fetch(status.url)).status, 'companies', companies.map((c) => c.name));
}
async function off(s) {
  assert.equal((await s.post('/api/paperclip/off')).status, 202);
  while ((await s.status()).state !== 'off') await sleep(500);
}
async function remove(s) {
  const began = Date.now();
  assert.equal((await s.post('/api/paperclip/remove')).status, 200);
  console.log('remove answered after ms', Date.now() - began);
}

const a = await service('one');
const b = await service('two');
try {
  console.log('--- one install');
  await installed(a);
  await on(a);
  await off(a);
  assert.deepEqual(processes().filter((l) => !l.includes('src/main.ts')), []);
  await remove(a);
  while (temporary().length) await sleep(1000);

  console.log('--- two services install at the same moment');
  await installed(a, b);
  const require = createRequire(join(app, 'package.json'));
  const cli = require('@vercel/cli-config');
  const inner = createRequire(require.resolve('@vercel/cli-config'));
  console.log('@vercel/cli-config loads; its zod', inner('zod/package.json').version, 'parses', cli.globalConfigSchema.safeParse({}).success, cli.authConfigSchema.safeParse({ token: 'x' }).success, cli.globalConfigSchema.safeParse(1).success);
  await on(a);
  await on(b);
  assert.equal((await b.post('/api/paperclip/remove')).status, 409);
  await off(b);
  const refused = await b.post('/api/paperclip/remove');
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /another project/);
  await off(a);
  assert.deepEqual(processes().filter((l) => !l.includes('src/main.ts')), []);
  console.log('processes left: none');

  const locked = JSON.parse(readFileSync(join(app, 'package-lock.json'), 'utf8')).packages;
  let count = 0;
  const unlisted = [];
  const walk = (path) => {
    const folder = join(app, path, 'node_modules');
    if (!existsSync(folder)) return;
    for (const entry of readdirSync(folder)) {
      if (entry.startsWith('.')) continue;
      for (const name of entry.startsWith('@') ? readdirSync(join(folder, entry)).map((n) => `${entry}/${n}`) : [entry]) {
        const at = `${path ? `${path}/` : ''}node_modules/${name}`;
        if (!existsSync(join(app, at, 'package.json'))) continue;
        const { version } = JSON.parse(readFileSync(join(app, at, 'package.json'), 'utf8'));
        count++;
        if (locked[at]?.version !== version) unlisted.push(`${at}@${version}`);
        walk(at);
      }
    }
  };
  walk('');
  console.log('installed packages', count, 'not as the lockfile says', JSON.stringify(unlisted));
  await remove(b);
  while (temporary().length) await sleep(1000);
  console.log('after remove', existsSync(app), readdirSync(tools), 'data kept', existsSync(join(a.data, 'paperclip', 'instances')), existsSync(join(b.data, 'paperclip', 'instances')));
  console.log('ALL PASSED');
} finally {
  a.child.kill('SIGTERM');
  b.child.kill('SIGTERM');
}
