// An experiment, not product code: can the Windows side talk to our service in WSL over the input and
// output of wsl.exe, several requests at once, with the event stream? For GitHub's machines only.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

if (!process.env.GITHUB_ACTIONS) throw new Error('GitHub only');
const WSL = 'C:\\Program Files\\WSL\\wsl.exe';
const env = { ...process.env, WSL_UTF8: '1' };
const work = resolve(process.env.RUNNER_TEMP, 'hf');
mkdirSync(work, { recursive: true });
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

function run(program, args, { input, timeout = 900_000, quiet } = {}) {
  const fd = input ? openSync(input, 'r') : 'ignore';
  const done = spawnSync(program, args, { env, timeout, stdio: [fd, 'pipe', 'pipe'], maxBuffer: 1 << 28 });
  if (input) closeSync(fd);
  if (done.status !== 0 && !quiet) throw new Error(`${program} ${args.join(' ')}: ${done.status} ${done.error ?? ''}\n${done.stderr}\n${done.stdout}`);
  return String(done.stdout);
}
const inside = (user, command, options) => run(WSL, ['-d', 'hyperfactory', '-u', user, '--cd', '/', '--exec', ...command], options);

async function download(name, url, want) {
  const bytes = Buffer.from(await (await fetch(url)).arrayBuffer());
  if (sha(bytes) !== want) throw new Error(`${name}: wrong checksum`);
  writeFileSync(resolve(work, name), bytes);
  return resolve(work, name);
}

console.log(run(WSL, ['--version']));
const debian = await download('debian.wsl', 'https://salsa.debian.org/debian/WSL/-/jobs/9606244/artifacts/raw/Debian_WSL_AMD64_v1.26.0.0.wsl',
  '5ec7dc68216e75d1d4d4761474e99d8461a98d316537110314b137122a879e0f');
const node = await download('node.tar.xz', 'https://nodejs.org/dist/v26.6.0/node-v26.6.0-linux-x64.tar.xz',
  'e53a8c8ca2ee7135de38e63859bd4f43002ae2d222f5b3a98ac1945db9f544bb');
run(WSL, ['--import', 'hyperfactory', resolve(work, 'disk'), debian, '--version', '2']);
writeFileSync(resolve(work, 'wsl.conf'), '[automount]\nenabled=false\nmountFsTab=false\n[interop]\nenabled=false\nappendWindowsPath=false\n[gpu]\nenabled=false\n[boot]\nsystemd=false\n[user]\ndefault=factory\n');
inside('root', ['tee', '/etc/wsl.conf'], { input: resolve(work, 'wsl.conf') });
run(WSL, ['--terminate', 'hyperfactory']);
writeFileSync(resolve(work, 'setup.sh'), `set -e
export DEBIAN_FRONTEND=noninteractive
from="[check-valid-until=no] http://snapshot.debian.org/archive"; day=20261220T000000Z
rm -rf /etc/apt/sources.list /etc/apt/sources.list.d/*
printf '%s\\n' "deb $from/debian/$day trixie main" "deb $from/debian/$day trixie-updates main" "deb $from/debian-security/$day trixie-security main" > /etc/apt/sources.list
apt-get -o Acquire::Retries=5 -o APT::Update::Error-Mode=any update -q
apt-get -o Acquire::Retries=5 install -y -q --no-install-recommends bubblewrap git xz-utils ca-certificates libatomic1 procps
useradd -m -s /bin/bash factory
mkdir -p /opt/service
`);
inside('root', ['bash', '-s'], { input: resolve(work, 'setup.sh') });
inside('root', ['tar', '-xJf', '-', '-C', '/usr/local', '--strip-components=1'], { input: node });
run('C:\\Windows\\System32\\tar.exe', ['-cf', resolve(work, 'service.tar'), 'src', 'package.json']);
inside('root', ['tar', '--no-same-owner', '-xf', '-', '-C', '/opt/service'], { input: resolve(work, 'service.tar') });
// Only for this experiment: listen on a socket file, and leave out the refusal of WSL.
inside('root', ['sed', '-i', 's|server.listen(port, .127.0.0.1., done)|server.listen(process.env.FACTORY_SOCKET, done)|', '/opt/service/src/main.ts']);
inside('root', ['sed', '-i', "s|if (/microsoft/i.test(.*) {|if (false) {|", '/opt/service/src/engine/sandbox-linux.ts']);
writeFileSync(resolve(work, 'relay.js'), "const s = require('node:net').connect(process.argv[2]);\nprocess.stdin.on('end', () => s.destroy()).pipe(s, { end: false });\ns.pipe(process.stdout);\ns.on('error', () => { process.exitCode = 1; }).on('close', () => process.stdin.destroy());\n");
inside('root', ['tee', '/opt/relay.js'], { input: resolve(work, 'relay.js') });
writeFileSync(resolve(work, 'project.sh'), `set -e
cd /home/factory
git init -q -b main project
cd project
echo 'require("node:test")("one", () => {});' > a.test.js
git add -A
git -c user.name=t -c user.email=t@example.invalid commit -qm first
printf '%s' '{"repoPath":"/home/factory/project","baseBranch":"main","checks":[{"name":"test","command":["node","--test"]}],"protectedPaths":[],"maxAttempts":2,"maxActiveRuns":1,"stageTimeoutMs":120000}' > /home/factory/config.json
`);
inside('factory', ['bash', '-s'], { input: resolve(work, 'project.sh') });

// ---- The service, held open by its own wsl.exe.
const wsl = (command) => spawn(WSL, ['-d', 'hyperfactory', '-u', 'factory', '--cd', '/opt/service', '--exec', ...command], { env, stdio: ['pipe', 'pipe', 'pipe'] });
const started = Date.now();
const service = wsl(['/usr/bin/env', 'FACTORY_PARENT=1', 'FACTORY_CONFIG=/home/factory/config.json', 'FACTORY_DATA=/home/factory/data',
  'FACTORY_SOCKET=/home/factory/service.sock', '/usr/local/bin/node', 'src/main.ts']);
let serviceLog = '';
service.stderr.on('data', (d) => { serviceLog += d; });
const ready = await new Promise((done, fail) => {
  let out = '';
  service.stdout.on('data', (d) => { out += d; if (out.includes('\n')) done(JSON.parse(out.split('\n')[0])); });
  service.on('exit', (code) => fail(new Error(`service ended ${code}: ${serviceLog}`)));
});
check(ready.factory === 1, `service ready after ${Date.now() - started} ms`);

// ---- One request, one wsl.exe.
const open = (method, path, body) => {
  const child = wsl(['/usr/local/bin/node', '/opt/relay.js', '/home/factory/service.sock']);
  const text = body === undefined ? '' : JSON.stringify(body);
  child.stdin.on('error', () => {});
  child.stdin.write(`${method} ${path} HTTP/1.0\r\nHost: localhost\r\nAuthorization: Bearer ${ready.token}\r\n` +
    (text ? `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\n` : '') + `\r\n${text}`);
  return child;
};
function call(method, path, body) {
  const at = Date.now();
  const child = open(method, path, body);
  const chunks = [];
  child.stdout.on('data', (d) => chunks.push(d));
  return new Promise((done) => {
    const timer = setTimeout(() => child.kill(), 60_000);
    child.on('close', () => {
      clearTimeout(timer);
      const [head, ...rest] = Buffer.concat(chunks).toString('utf8').split('\r\n\r\n');
      let json = null;
      try { json = JSON.parse(rest.join('\r\n\r\n')); } catch {}
      done({ code: Number(head.split(' ')[1]), json, ms: Date.now() - at });
    });
  });
}
const times = (list) => { const s = list.map((r) => r.ms).sort((a, b) => a - b); return `ms: least ${s[0]}, middle ${s[s.length >> 1]}, most ${s.at(-1)}`; };

const one = [];
for (let i = 0; i < 100; i++) one.push(await call('GET', '/api/state'));
check(one.every((r) => r.code === 200 && r.json?.config), `100 requests one after another, ${times(one)}`);
for (const count of [8, 32, 64]) {
  const at = Date.now();
  const many = await Promise.all(Array.from({ length: count }, () => call('GET', '/api/state')));
  check(many.every((r) => r.code === 200), `${count} at once, all answered in ${Date.now() - at} ms, ${times(many)}`);
}

// The event stream stays open while the demo run is asked for, watched and approved.
const events = open('GET', '/api/events');
const seen = [];
let stream = '';
events.stdout.on('data', (d) => { stream += d; for (const line of String(d).split('\n')) if (line.startsWith('data:')) seen.push({ at: Date.now(), line: line.trim() }); });
await new Promise((r) => setTimeout(r, 2000));
check(stream.includes(': connected'), 'event stream: first line arrived while the stream stays open');
check((await call('POST', '/api/connections/select', { tool: 'demo', auth: 'none', provider: null, model: null })).code === 200, 'demo chosen');
const asked = Date.now();
const made = await call('POST', '/api/runs', { title: 'Say hello', description: 'A demo request.' });
check(made.code === 201, `run asked for (${made.ms} ms)`);
const id = made.json.run.id;
const until = async (states) => {
  for (let i = 0; i < 240; i++) {
    const { json } = await call('GET', `/api/runs/${id}`);
    if (states.includes(json.run.state)) return json.run;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`the run did not get to ${states}: ${serviceLog}`);
};
let now = await until(['AWAITING_APPROVAL', 'FAILED', 'DONE', 'CANCELLED']);
check(now.state !== 'FAILED', `the run is ${now.state} after ${Date.now() - asked} ms`);
const before = seen.length;
check(before > 3 && seen[0].at - asked < 5000, `events arrived as things happened: ${before}, the first ${seen[0]?.at - asked} ms after asking, over ${seen.at(-1)?.at - seen[0]?.at} ms`);
const sha1 = now.candidateSha ?? now.sha ?? now.commit;
console.log('run fields:', Object.keys(now).join(' '));
const approved = await call('POST', `/api/runs/${id}/actions`, { type: 'approve', sha: sha1 });
console.log('approve:', approved.code, approved.json?.error ?? approved.json?.run?.state);
await new Promise((r) => setTimeout(r, 2000));
check(approved.code === 200 && seen.length > before, `approval answered ${approved.code} and was told on the stream`);
events.kill();
await new Promise((r) => setTimeout(r, 2000));
const relays = () => Number(inside('factory', ['sh', '-c', 'pgrep -fc "[r]elay.js" || true']).trim());
check(relays() === 0, `wsl.exe of the stream killed: ${relays()} relays left inside`);

// Bytes pass unchanged and in one piece, both ways at once.
const blob = randomBytes(64 << 20);
const echo = wsl(['cat']);
const back = createHash('sha256');
let got = 0;
const at = Date.now();
echo.stdout.on('data', (d) => { back.update(d); got += d.length; });
echo.stdin.end(blob);
await new Promise((r) => echo.on('close', r));
check(got === blob.length && back.digest('hex') === sha(blob), `64 MiB there and back unchanged in ${Date.now() - at} ms`);

// Why a socket file and not 127.0.0.1: what a program on Windows reaches of a port inside.
const listener = wsl(['/usr/local/bin/node', '-e', "require('node:http').createServer((q, s) => s.end('inside')).listen(4600, '127.0.0.1', () => console.log('up')); setTimeout(() => process.exit(), 30000)"]);
await new Promise((r) => listener.stdout.once('data', r));
await new Promise((r) => setTimeout(r, 2000));
const reached = await fetch('http://127.0.0.1:4600').then((r) => r.text()).catch(() => 'not reached');
console.log(`     a port on 127.0.0.1 inside, asked from a program on Windows: ${reached}`);
listener.kill();

service.kill();
await new Promise((r) => setTimeout(r, 2000));
check(Number(inside('factory', ['sh', '-c', 'pgrep -fc "[s]rc/main.ts" || true']).trim()) === 0, 'wsl.exe of the service killed: no service left inside');
if (serviceLog) console.log('service said:', serviceLog.slice(0, 2000));
run(WSL, ['--unregister', 'hyperfactory']);
console.log(failed ? `${failed} FAILED` : 'all passed');
process.exit(failed ? 1 : 0);
