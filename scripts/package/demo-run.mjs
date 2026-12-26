// Starts the bundled service as the window does and takes one demo run to DONE over its API.
//   node demo-run.mjs <Resources folder of the app> <empty work folder>
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const [resources, work] = process.argv.slice(2);
const repo = join(work, 'a small project');
const data = join(work, 'data');
mkdirSync(repo);
mkdirSync(data);
const git = (...args) =>
  execFileSync('/usr/bin/git', ['-C', repo, '-c', 'user.name=Check', '-c', 'user.email=check@localhost', ...args]);
git('init', '-q', '-b', 'main');
writeFileSync(join(repo, 'README.md'), 'A small project.\n');
git('add', '-A');
git('commit', '-q', '-m', 'start');

const config = join(work, 'factory.json');
writeFileSync(config, JSON.stringify({
  repoPath: repo, baseBranch: 'main', checks: [{ name: 'written', command: ['/bin/test', '-d', 'factory-demo'] }],
  protectedPaths: [], maxAttempts: 1, maxActiveRuns: 1, stageTimeoutMs: 60000,
}));
// The demo tool, chosen in the data folder: asking the service to choose would also ask real tools for their state.
writeFileSync(join(data, 'connections.json'), JSON.stringify({ tool: 'demo', auth: 'none', provider: null, model: null }));

const service = spawn(process.execPath, ['src/main.ts'], {
  cwd: join(resources, 'service'),
  env: { ...process.env, PORT: '0', FACTORY_PARENT: '1', FACTORY_CONFIG: config, FACTORY_DATA: data },
  stdio: ['pipe', 'pipe', 'inherit'],
});
const exited = new Promise((done) => service.on('exit', done));
const limit = setTimeout(() => {
  service.kill('SIGKILL');
  console.error('demo run: took longer than 2 minutes');
  process.exit(1);
}, 120_000);

try {
  const line = await Promise.race([
    new Promise((done) => createInterface({ input: service.stdout }).once('line', done)),
    exited.then((code) => { throw new Error(`the service stopped with ${code} before it was ready`); }),
  ]);
  const { url, token } = JSON.parse(line);
  const api = async (path, body) => {
    const reply = await fetch(`${url}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    if (!reply.ok) throw new Error(`${path}: ${reply.status} ${await reply.text()}`);
    return reply.json();
  };
  // What the factory may add to the person's project: nothing until approval, then one branch.
  const lines = (...args) => git(...args).toString().split('\n').filter(Boolean);
  const refs = () => lines('for-each-ref', '--format=%(refname) %(objectname)');
  const worktrees = () => lines('worktree', 'list', '--porcelain');
  const same = (what, found, expected) => {
    if (found.join('\n') !== expected.join('\n')) throw new Error(`${what} in the project: ${found.join(', ')}; expected: ${expected.join(', ')}`);
  };
  const before = { refs: refs(), worktrees: worktrees() };
  const { run } = await api('/api/runs', { title: 'Check the installer', description: '' });
  const until = async (state) => {
    for (;;) {
      const now = (await api(`/api/runs/${run.id}`)).run;
      if (now.state === state) return now;
      if (now.state === 'NEEDS_ATTENTION') throw new Error(`the run needs attention: ${now.reason}`);
      await sleep(200);
    }
  };
  const waiting = await until('AWAITING_APPROVAL');
  same('before approval, refs', refs(), before.refs);
  same('before approval, worktrees', worktrees(), before.worktrees);
  console.log('demo run: AWAITING_APPROVAL, the project has no new branch or worktree');
  await api(`/api/runs/${run.id}/actions`, { type: 'approve', sha: waiting.headSha });
  await until('DONE');
  same('after approval, refs', refs(), [...before.refs, `refs/heads/factory/${run.id} ${waiting.headSha}`].sort());
  same('after approval, worktrees', worktrees(), before.worktrees);
  console.log(`demo run: approved and DONE, the project has the new branch factory/${run.id} and nothing else`);
} finally {
  service.stdin.end(); // the window's way of stopping it
  const code = await Promise.race([exited, sleep(10_000, 'still running')]);
  clearTimeout(limit);
  if (code !== 0) {
    service.kill('SIGKILL');
    console.error(`demo run: the service ended with ${code}`);
    process.exitCode = 1;
  }
}
