// Temporary: one real install through the service's own code, then start, answer, stop, remove.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, statfsSync } from 'node:fs';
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
const paperclip = createPaperclip({ dataDir: data, engine, store });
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
console.log('program MB', size(join(data, 'tools/paperclip')), 'tools', readdirSync(join(data, 'tools')));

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
await post('/api/paperclip/remove');
console.log('after remove', existsSync(join(data, 'tools/paperclip')), readdirSync(join(data, 'tools')), 'data kept', existsSync(join(data, 'paperclip/instances')));
server.close();
server.closeAllConnections();
