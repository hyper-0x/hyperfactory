// Temporary: one real install through the service's own code, then start, answer, stop, remove.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statfsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createPaperclip } from '../src/paperclip/paperclip.ts';
import { createServer } from '../src/server/server.ts';
import { openStore } from '../src/store/store.ts';

const data = mkdtempSync(join(process.env.RUNNER_TEMP!, 'pcreal-'));
const token = 'ef'.repeat(32);
const store = openStore(':memory:');
const engine = { subscribe: () => () => {}, unready: () => null } as never;
const tools = join(data, 'shared-tools');
const paperclip = createPaperclip({ dataDir: data, tools, engine, store });
const server = createServer({ engine, store, config: {} as never, connections: { subscribe: () => () => {} } as never, paperclip, webDir: data, token });
await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
paperclip.boot(address);
const post = async (path: string) => {
  const reply = await fetch(address + path, { method: 'POST', body: '{}', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
  console.log(path, reply.status, await reply.text());
};
const used = () => { const s = statfsSync(data); return (s.blocks - s.bfree) * s.bsize; };
const processes = () => execFileSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' }).split('\n').filter((line) => line.includes(data) && !line.includes('pc-real'));
const size = (path: string) => execFileSync('du', ['-sm', path], { encoding: 'utf8' }).split('\t')[0];

const before = used();
let peak = before;
let began = Date.now();
await post('/api/paperclip/install');
while (paperclip.status().install?.running) { await sleep(2000); peak = Math.max(peak, used()); }
console.log('install seconds', (Date.now() - began) / 1000, 'peak MB', Math.round((peak - before) / 1e6));
console.log('status', JSON.stringify(paperclip.status()));
if (paperclip.status().state !== 'off') process.exit(1);
console.log('program MB', size(join(tools, 'paperclip')), 'tools', readdirSync(tools));

for (const round of [1, 2]) {
  began = Date.now();
  await post('/api/paperclip/on');
  while (paperclip.status().state === 'starting') await sleep(500);
  console.log('round', round, 'start seconds', (Date.now() - began) / 1000, JSON.stringify(paperclip.status()));
  if (paperclip.status().state !== 'on') process.exit(1);
  const url = paperclip.status().url!;
  console.log('health', await (await fetch(`${url}/api/health`)).text());
  console.log('pages', (await fetch(url)).status, 'companies', await (await fetch(`${url}/api/companies`)).text().then((t) => t.slice(0, 120)));
  await post('/api/paperclip/remove');
  await post('/api/paperclip/off');
  while (paperclip.status().state !== 'off') await sleep(500);
  console.log('processes left', processes());
}

// Every installed package, against the lockfile at the same place.
const app = join(tools, 'paperclip');
const locked = JSON.parse(readFileSync(join(app, 'package-lock.json'), 'utf8')).packages;
let count = 0;
const unlisted: string[] = [];
const walk = (folder: string, path: string) => {
  if (!existsSync(folder)) return;
  for (const entry of readdirSync(folder)) {
    if (entry.startsWith('.')) continue;
    for (const name of entry.startsWith('@') ? readdirSync(join(folder, entry)).map((inner) => `${entry}/${inner}`) : [entry]) {
      const at = `${path}node_modules/${name}`;
      if (!existsSync(join(app, at, 'package.json'))) continue;
      const { version } = JSON.parse(readFileSync(join(app, at, 'package.json'), 'utf8'));
      count++;
      if (locked[at]?.version !== version) unlisted.push(`${at}@${version}`);
      walk(join(app, at, 'node_modules'), `${at}/`);
    }
  }
};
walk(join(app, 'node_modules'), '');
console.log('installed packages', count, 'not as the lockfile says', unlisted.length, JSON.stringify(unlisted));

began = Date.now();
await post('/api/paperclip/remove');
console.log('remove answered after ms', Date.now() - began, readdirSync(tools));
began = Date.now();
await post('/api/paperclip/install');
while (paperclip.status().install?.running || readdirSync(tools).some((name) => name.startsWith('paperclip.tmp-'))) await sleep(2000);
console.log('install again, while deleting: seconds', (Date.now() - began) / 1000, JSON.stringify(paperclip.status()), readdirSync(tools));
await post('/api/paperclip/remove');
while (readdirSync(tools).some((name) => name.startsWith('paperclip.tmp-'))) await sleep(1000);
console.log('after remove', existsSync(app), readdirSync(tools), 'data kept', existsSync(join(data, 'paperclip/instances')));
server.close();
server.closeAllConnections();
