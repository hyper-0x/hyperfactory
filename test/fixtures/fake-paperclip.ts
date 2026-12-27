// A stand-in for Paperclip: the program, its database process and the few routes the factory uses.
// What it does wrong on purpose is named in <data folder>/fake.json. Tests drive it through /api/test.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

const dir = process.argv[process.argv.indexOf('--data-dir') + 1]!;
const read = (name: string, otherwise: any) => (existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), 'utf8')) : otherwise);
const mode: { health?: boolean; exit?: boolean; stubborn?: boolean; companyId?: string; redirect?: boolean; identifier?: string; late?: boolean } = read('../fake.json', {}); // beside our folder, which a first start moves away
writeFileSync(join(dir, 'seen.json'), JSON.stringify({ args: process.argv.slice(2), env: process.env }));
if (mode.exit) process.exit(3);

// The database: in our process group, as Postgres is. A stubborn one needs SIGKILL, and says when it has become so.
const stubborn = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'stubborn'))}, '');`;
spawn(process.execPath, ['-e', `${mode.stubborn ? stubborn : ''} setInterval(() => {}, 1000)`, `database-of-${dir}`], { stdio: 'ignore' });

const db = read('db.json', { companies: [], agents: [], issues: [], patches: [], comments: [], runs: {}, early: 0, failWrites: false, hold: false });
// As the real one after a restart: a run that was going is lost.
for (const run of Object.values<any>(db.runs)) if (run.status === 'running') run.status = 'failed';
// Whole or not at all: a stop in the middle would leave a file that the next start cannot read.
const save = () => {
  writeFileSync(join(dir, 'db.json.tmp'), JSON.stringify(db));
  renameSync(join(dir, 'db.json.tmp'), join(dir, 'db.json'));
};

async function assign(input: { issueId?: string; title?: string; description?: string; to?: string | null }) {
  const agent = db.agents.at(-1);
  let issue = db.issues.find((i: any) => i.id === input.issueId);
  if (!issue) db.issues.push((issue = { id: randomUUID(), identifier: mode.identifier ?? `HYP-${db.issues.length + 1}`, title: input.title, description: input.description, status: 'todo' }));
  Object.assign(issue, { assigneeAgentId: input.to === undefined ? agent.id : input.to, assigneeUserId: null, status: 'in_progress' });
  const runId = randomUUID();
  db.runs[runId] = { status: 'running', issueId: issue.id };
  save();
  const { url, headers } = agent.adapterConfig;
  const reply = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ agentId: agent.id, runId, context: { issueId: issue.id } }) });
  // Ends a little after the answer, as the real one does.
  if (!db.hold) setTimeout(() => { db.runs[runId].status = 'succeeded'; save(); }, 150);
  return { issueId: issue.id, runId, reply: reply.status };
}

async function route(method: string, path: string, body: any): Promise<[number, unknown]> {
  const [address, search] = path.split('?');
  const [, , kind, id, sub] = address!.split('/');
  const query = new URLSearchParams(search);
  if (kind === 'health') return [mode.health === false ? 503 : 200, {}];
  if (mode.redirect && kind === 'companies' && method === 'POST') return [307, {}];
  if (kind === 'elsewhere') return [201, { id: 'followed' }];
  if (kind === 'test') {
    if (method === 'GET') return [200, db];
    // It says what it was told in confidence, and stops.
    if (id === 'die') {
      console.log(`the header was ${db.agents.at(-1).adapterConfig.headers['x-factory-secret']}\nlast words`);
      setTimeout(() => process.exit(7), 50);
      return [200, {}];
    }
    if (id === 'assign') return [200, await assign(body)];
    Object.assign(db, body);
    save();
    return [200, {}];
  }
  if (kind === 'companies' && !id) {
    const company = { id: mode.companyId ?? randomUUID(), ...body };
    db.companies.push(company);
    save();
    return [201, company];
  }
  if (kind === 'companies' && !sub) {
    const company = db.companies.find((c: any) => c.id === id);
    return company ? [200, company] : [404, {}];
  }
  if (kind === 'companies' && sub === 'issues') {
    (db.lists ??= []).push(search);
    save();
    if (db.failLists > 0) return [500, { left: db.failLists-- }];
    const after = query.get('afterId') ?? '';
    const mine = db.issues.filter((i: any) => i.assigneeAgentId === query.get('assigneeAgentId') && i.id > after);
    if (query.get('sortField') === 'id') mine.sort((a: any, b: any) => (a.id < b.id ? -1 : 1));
    // listAs: a list read a moment before the tasks changed.
    return [200, mine.slice(0, Number(query.get('limit'))).map((i: any) => (db.listAs ? { ...i, status: db.listAs } : i))];
  }
  if (kind === 'companies' && method === 'GET') return [200, db.agents.filter((a: any) => a.companyId === id)];
  if (kind === 'companies') {
    const agent = { id: randomUUID(), companyId: id, lifecycleState: 'preparing', ...body };
    db.agents.push(agent);
    save();
    const ready = (probe: number) => { Object.assign(agent, { probe, lifecycleState: 'ready' }); save(); };
    void fetch(agent.adapterConfig.url, { method: 'HEAD' }).then((reply) => ready(reply.status), () => ready(0));
    return [201, agent];
  }
  if (kind === 'agents') {
    const agent = db.agents.find((a: any) => a.id === id);
    if (method === 'PATCH') { Object.assign(agent, body); save(); }
    return agent ? [200, agent] : [404, {}];
  }
  if (kind === 'heartbeat-runs') return db.runs[id!] ? [200, db.runs[id!]] : [404, {}];
  const issue = db.issues.find((i: any) => i.id === id);
  if (issue && sub === 'runs') return [200, Object.values(db.runs).filter((r: any) => r.issueId === id)];
  if (!issue) return [404, {}];
  if (method === 'GET' && sub === 'comments') return [200, db.comments.filter((c: any) => c.issueId === id).reverse()];
  if (method === 'GET' && db.failRead === id) {
    db.failRead = null;
    return [500, {}];
  }
  if (method === 'GET') return [200, issue];
  if (db.failWrites) return [500, {}];
  // Handing over while the call still runs blocks the real one.
  if ('assigneeAgentId' in body && Object.values(db.runs).some((r: any) => r.issueId === id && r.status === 'running')) db.early++;
  // As the real one: work in progress needs someone to do it.
  const after = { ...issue, ...body };
  if (after.status === 'in_progress' && !after.assigneeAgentId && !after.assigneeUserId) return [422, {}];
  if (body.comment) db.comments.push({ issueId: id, body: body.comment });
  Object.assign(issue, body, { comment: undefined });
  db.patches.push({ issueId: id, ...body });
  save();
  return [200, issue];
}

const server = http.createServer((req, res) => {
  let text = '';
  req.on('data', (d) => { text += d; }).on('end', async () => {
    const [status, value] = await route(req.method!, req.url!, text ? JSON.parse(text) : undefined);
    res.writeHead(status, { 'content-type': 'application/json', ...(status === 307 ? { location: '/api/elsewhere' } : {}) }).end(JSON.stringify(value));
  });
});

// late: it listens only once a file "go" is there, so that a test can take its port first.
while (mode.late && !existsSync(join(dir, 'go'))) await new Promise((done) => setTimeout(done, 20));
// As the real one: a taken port is left for the next, and the line it writes says which it has.
const listen = (port: number) => server.once('error', () => listen(port + 1)).listen(port, '127.0.0.1');
server.once('listening', () => {
  const { port } = server.address() as AddressInfo;
  // In two pieces, as a full pipe may hand it on.
  process.stdout.write('\x1b[32mINFO\x1b[39m: \x1b[36mServer listener ');
  setTimeout(() => process.stdout.write(`bound on 127.0.0.1:${port}; startup recovery in progress\x1b[39m\n`), 100);
});
listen(Number(process.env.PORT));
