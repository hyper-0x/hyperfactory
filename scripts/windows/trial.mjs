// The whole of the Windows beta on a throwaway GitHub machine: set-up from nothing, a run, the escape acts,
// kills in the middle, a low disk, a system of the same name, clean removal. Never on a person's computer.
//   node scripts/windows/trial.mjs <folder with the program built with test-runs> <released one's> <downloads>
// The downloads are those of system.mjs: the trial makes systems of its own beside ours from them.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';

if (!process.env.GITHUB_ACTIONS) throw new Error('GitHub only');
const [app, release, downloads] = process.argv.slice(2).map((folder) => resolve(folder));
const temp = process.env.RUNNER_TEMP;
const local = process.env.LOCALAPPDATA;
const WSL = 'C:\\Program Files\\WSL\\wsl.exe';
const env = { ...process.env, WSL_UTF8: '1' };
delete env.PSModulePath;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const note = (what) => console.log(`     ${what}`);
const title = (what) => console.log(`\n== ${what}`);
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

function sh(program, args, { input, timeout = 900_000, vars = {} } = {}) {
  const at = Date.now();
  const done = spawnSync(program, args, { env: { ...env, ...vars }, input, timeout, maxBuffer: 1 << 28, encoding: 'utf8' });
  const out = `${done.stdout ?? ''}${done.stderr ?? ''}`.replaceAll('\0', '');
  return { code: done.status, out, ms: Date.now() - at, timedOut: done.error?.code === 'ETIMEDOUT' };
}
function must(program, args, options) {
  const done = sh(program, args, options);
  if (done.code !== 0) throw new Error(`${program} ${args.join(' ')}: ${done.code}\n${done.out}`);
  return done;
}
const inside = (script, { user = 'root', system = 'hyperfactory' } = {}) => sh(WSL, ['-d', system, '-u', user, '--cd', '/', '--exec', 'sh', '-s'], { input: script });
const powershell = (script) => sh('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]).out.trim();
const systems = () => powershell(`Get-ChildItem HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss -ErrorAction SilentlyContinue | ForEach-Object { $v = Get-ItemProperty $_.PSPath; if ($v.DistributionName) { $_.PSChildName + ' ' + $v.DistributionName + ' ' + $v.BasePath } }`);
const defaultSystem = () => powershell(`(Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss -ErrorAction SilentlyContinue).DefaultDistribution`);
const registered = (name) => systems().split(/\r?\n/).find((line) => line.split(' ')[1] === name);
const hf = (args, { folder = app, ...options } = {}) => sh(join(folder, 'hyperfactory-wsl.exe'), args, options);
const show = (done) => console.log(done.out.trim().split('\n').map((line) => `     | ${line}`).join('\n'));
const data = join(local, 'Hyperfactory', 'linux');
const size = (path) => `${Math.round(statSync(path).size / 1048576)} MB`;

function project(name, test) {
  const folder = join(temp, name);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'package.json'), '{"type":"commonjs"}\n');
  writeFileSync(join(folder, 'a.test.js'), test);
  const git = (...args) => must('git', ['-C', folder, ...args]).out.trim();
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'first');
  return { folder, git };
}

/** A demo run that was approved: the branch is in the project, and nothing else of it changed. */
function demo(what, { name: named = 'project', as = (path) => path, ...options } = {}) {
  // The check itself looks that it is not root: root in our system can reach the Windows drives.
  const { folder, git } = project(named, "require('node:test')('one', () => require('node:assert').notEqual(process.getuid(), 0));\n");
  const head = git('rev-parse', 'HEAD');
  const done = hf(['demo', as(folder)], { input: 'yes\n', ...options });
  show(done);
  const branch = git('for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/factory');
  const [name, sha] = branch.split(' ');
  check(done.code === 0 && name?.startsWith('factory/') && done.out.includes(`Commit ${sha}.`), `${what}: the approved branch ${name} is in the project (${done.ms} ms)`);
  check(git('rev-parse', 'HEAD') === head && git('status', '--porcelain') === '' && git('symbolic-ref', 'HEAD') === 'refs/heads/main', `${what}: nothing else in the project changed`);
  return done;
}
/** Set up, and no demo yet: the service must refuse with this. */
function refused(what, sentence) {
  const { folder } = project('project', "require('node:test')('one', () => {});\n");
  const done = hf(['demo', folder], { input: 'yes\n' });
  show(done);
  check(done.code === 1 && done.out.includes(sentence), `${what}: the service does not start`);
}
const setUp = (what, ...flags) => {
  const done = hf(['setup', ...flags]);
  show(done);
  check(done.code === 0, `${what} (${done.ms} ms)`);
  return done;
};
const left = () => Number(inside(`cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' '\\n' | grep -cE '^(marker-child|src/main.ts|/opt/hyperfactory/relay.js)$' || true\n`).out.trim());

title('A fresh machine: no WSL');
sh(WSL, ['--uninstall']);
for (let i = 0; i < 30 && existsSync(WSL); i++) await pause(2000);
check(!existsSync(WSL), 'WSL is not installed');
const wslconfig = join(process.env.USERPROFILE, '.wslconfig');
const before = { wslconfig: existsSync(wslconfig), systems: systems() };
note(`systems registered before: ${before.systems || 'none'}`);

title('An older WSL is left as it is');
const old = join(temp, 'wsl-older.msi');
must('curl.exe', ['-sSfL', '--proto', '=https', '--retry', '3', '--max-time', '900', '-o', old, 'https://github.com/microsoft/WSL/releases/download/2.5.10/wsl.2.5.10.0.x64.msi']);
// Checked like the one the program downloads, before it is run here.
if (createHash('sha256').update(readFileSync(old)).digest('hex') !== '1b3e238f39afab2040907c616df101d63181579d68b3260d5147fb3985b37872') throw new Error('the older installer: wrong checksum');
const signer = powershell(`$s = Get-AuthenticodeSignature -LiteralPath '${old}'; "$($s.Status) $($s.SignerCertificate.Subject)"`);
if (!signer.startsWith('Valid ') || !signer.includes('O=Microsoft Corporation')) throw new Error(`the older installer: ${signer}`);
const msi = (mode) => sh('msiexec.exe', [mode, old, '/qn', '/norestart']).code;
check([0, 3010].includes(msi('/i')) && existsSync(WSL), 'WSL 2.5.10 is installed');
const version = () => sh(WSL, ['--version']).out.split('\n')[0].trim();
const older = version();
const leftAlone = hf(['setup', '--agree']);
show(leftAlone);
check(leftAlone.code === 1 && leftAlone.out.includes('WSL 2.5.10 is installed') && leftAlone.out.includes('or newer is needed') && !existsSync(data) && !registered('hyperfactory'), 'an older WSL: one sentence, nothing installed or made');
check(version() === older, `and it is as it was (${older})`);
msi('/x');
for (let i = 0; i < 30 && existsSync(WSL); i++) await pause(2000);
check(!existsSync(WSL), 'taken off again for what follows');

title('Asked before anything is changed');
const asked = hf(['setup']);
show(asked);
check(asked.code === 3 && asked.out.includes('WSL') && asked.out.includes('Nothing was changed') && !existsSync(WSL) && !existsSync(data) && !registered('hyperfactory'), 'without agreement: what is needed is said, and nothing is changed');

title('A disk with little room');
const disk = (name, mb, letter) => {
  const file = join(temp, `${name}.vhdx`);
  must('diskpart.exe', ['/s', (writeFileSync(join(temp, 'disk.txt'), `create vdisk file="${file}" maximum=${mb} type=expandable\nattach vdisk\ncreate partition primary\nformat fs=ntfs quick\nassign letter=${letter}\n`), join(temp, 'disk.txt'))]);
  return `${letter}:\\local`;
};
const small = hf(['setup', '--agree'], { vars: { LOCALAPPDATA: disk('small', 1000, 'S') } });
show(small);
check(small.code === 1 && small.out.includes('GB of free disk space') && !existsSync(WSL) && !registered('hyperfactory'), 'set-up on a small disk: one sentence, nothing installed');

title('Set-up from nothing');
const first = setUp('set up on a machine without WSL', '--agree');
note(`files beside the program: system.tar.xz ${size(join(app, 'files', 'system.tar.xz'))}; program ${size(join(app, 'hyperfactory-wsl.exe'))}`);
note(sh(WSL, ['--version']).out.split('\n').slice(0, 2).join(', '));
note(`our disk after set-up: ${size(join(data, 'disk', 'ext4.vhdx'))}; WSL installed: ${powershell("[int]((Get-ChildItem 'C:\\Program Files\\WSL' -Recurse | Measure-Object Length -Sum).Sum / 1MB)")} MB`);
check(!existsSync(join(data, 'wsl.msi')), 'the installer file is gone');
setUp('set-up again, over a whole system');

title('A run');
demo('first run');
demo('second run');
const odd = 'My project (100% sure) blåbærsyltetøy 日本';
demo('a folder with spaces, %, and letters beyond English', { name: odd });
demo('the same folder by the name of a network share', { name: odd, as: (path) => `\\\\localhost\\${path[0]}$${path.slice(2)}` });
const handedOut = (() => {
  const { folder, git } = project('project', "require('node:test')('one', () => {});\n");
  const done = hf(['demo', folder], { folder: release, input: 'yes\n' });
  show(done);
  return done.code === 1 && done.out.includes('runs are not available on Windows yet') && git('for-each-ref', 'refs/heads/factory') === '';
})();
check(handedOut, 'the program as handed out asks for no run');
const asRoot = inside(`cd /opt/hyperfactory/service && FACTORY_CONFIG=$(ls /home/factory/projects/*/config.json | head -n 1) FACTORY_DATA=/tmp/as-root PORT=0 timeout 60 /usr/local/bin/node src/main.ts </dev/null\n`);
show(asRoot);
check(asRoot.code === 1 && asRoot.out.includes('does not run as root'), 'started as root in our system, the service does not run');

title('A new version brings a new system');
// What an older one looks like to the program: whole, and marked as another's.
const mark = () => inside('cat /opt/hyperfactory/ready\n').out.trim();
const current = mark();
const age = () => inside('echo older > /opt/hyperfactory/ready && touch /root/older && echo kept > /home/factory/projects/marker && chown factory: /home/factory/projects/marker\n').code === 0;
const replaced = () => mark() === current && inside('test ! -e /root/older && grep -q kept /home/factory/projects/marker && ls /home/factory/projects/*/data/factory.db\n').code === 0 && !existsSync(join(data, 'projects.tar'));
check(age(), 'our system, made to look older');
setUp('a new system takes its place');
check(replaced(), 'it is new, and the projects and their runs came over');
check(age(), 'older again');
const tiny = "require('node:test')('one', () => {});\n";
/** A demo held at its run's approval. */
async function atApproval(what) {
  const child = spawn(join(app, 'hyperfactory-wsl.exe'), ['demo', project('project', tiny).folder], { env });
  let heard = '';
  const ended = new Promise((done) => child.on('close', done));
  child.stdout.on('data', (d) => { heard += d; });
  for (let i = 0; i < 90 && !heard.includes('Type yes'); i++) await pause(1000);
  check(heard.includes('Type yes'), what);
  return { child, ended };
}
const stays = (what, sentence) => {
  const done = hf(['setup', '--delete-runs']);
  show(done);
  check(done.code === 5 && done.out.includes(sentence) && mark() === 'older' && inside('test -e /root/older\n').code === 0, `${what}: the old system stays, --delete-runs or not`);
};
const open = await atApproval('a run is open in the older system');
stays('with the program open in it', 'Close it');
open.child.stdin.end('yes\n');
check(await open.ended === 0, 'and that run goes on to its end');
setUp('after it, the new system takes its place');
check(replaced(), 'it is new, with the projects');
const left1 = await atApproval('another run');
left1.child.stdin.end('no\n');
await left1.ended;
check(age(), 'older once more, with a run left unfinished');
stays('with a run not finished', '1 of your runs are not finished');
inside(`echo ${current} > /opt/hyperfactory/ready\n`);

title('Escape acts, in our sandbox in our system, and without it in an ordinary system beside');
const control = 'hf-control';
must(WSL, ['--import', control, join(temp, 'control'), join(downloads, 'debian.wsl'), '--version', '2']);
const toLinux = (path) => `/mnt/${path[0].toLowerCase()}${path.slice(2).replaceAll('\\', '/')}`;
const nodeFile = toLinux(join(downloads, 'node.tar.xz'));
const actsFile = resolve('scripts/windows/acts.mjs');
const prepared = inside(`set -e
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends python3-minimal xz-utils libatomic1 >/dev/null
tar -xJf '${nodeFile}' -C /usr/local --strip-components=1
mkdir -p /srv/t && cp '${toLinux(actsFile)}' /srv/t/
`, { system: control });
check(prepared.code === 0, `the ordinary system is ready ${prepared.code === 0 ? '' : prepared.out}`);
const windows = createServer((socket) => socket.end()).listen(4555, '0.0.0.0');
// On this throwaway machine only, so that the control can reach it.
powershell('New-NetFirewallRule -DisplayName hf-trial -Direction Inbound -Protocol TCP -LocalPort 4555 -Action Allow | Out-Null');
const addresses = Object.values(networkInterfaces()).flat().filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address).join(',');
// Our system cannot see Windows' disks: the file goes in through a pipe.
must(WSL, ['-d', 'hyperfactory', '-u', 'root', '--cd', '/', '--exec', 'mkdir', '-p', '/srv/t/work']);
must(WSL, ['-d', 'hyperfactory', '-u', 'root', '--cd', '/', '--exec', 'tee', '/srv/t/acts.mjs'], { input: readFileSync(actsFile, 'utf8') });
inside('chown -R factory: /srv/t\n');
const acts = async (system, user, mode, program) => {
  // Not spawnSync: the listener on Windows has to answer meanwhile.
  const child = spawn(WSL, ['-d', system, '-u', user, '--cd', '/', '--exec', '/usr/local/bin/node', '/srv/t/acts.mjs', mode, program, addresses], { env });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  await new Promise((done) => child.on('close', done));
  note(`${system} ${mode}: ${out.trim()}`);
  return JSON.parse(out.trim().split('\n').at(-1));
};
// A real service runs meanwhile, held at its run's approval: its socket and its process are there to be reached.
const waiting = spawn(join(app, 'hyperfactory-wsl.exe'), ['demo', project('project', "require('node:test')('one', () => {});\n").folder], { env });
let said = '';
const gone = new Promise((done) => waiting.on('close', done));
waiting.stdout.on('data', (d) => { said += d; });
for (let i = 0; i < 90 && !said.includes('Type yes'); i++) await pause(1000);
check(said.includes('Type yes'), 'a service is running and holds a run');
const free = await acts(control, 'root', 'outside', '/mnt/c/Windows/System32/hostname.exe');
const kept = await acts('hyperfactory', 'factory', 'sandbox', '/opt/hyperfactory/windows-probe.exe');
// The same acts in OUR system as its ordinary user, without the sandbox: what is refused here already,
// the settings of the system refuse; what works here and not above, the sandbox refuses.
const unboxed = await acts('hyperfactory', 'factory', 'outside', '/opt/hyperfactory/windows-probe.exe');
check(!unboxed.windowsDrive && unboxed.windowsProgram !== true && unboxed.initProgram !== true, `without the sandbox, the settings of our system keep Windows drives and programs away (programs: ${unboxed.windowsProgram}, through /init: ${unboxed.initProgram})`);
const service = ['serviceSocket', 'serviceProcess'];
for (const act of Object.keys(kept)) {
  check(kept[act] === false, `${act}: refused in our sandbox`);
  // The service is in our system only; the control for it is the same user there, without the sandbox.
  if (act === 'windowsByItsAddress') note(`control: Windows by its own addresses ${free[act] ? 'reached' : 'not reached, so its refusal shows nothing'}`);
  else if (service.includes(act)) check(unboxed[act] === true, `${act}: the control, without the sandbox in our system, worked`);
  else check(free[act] === true, `${act}: the control, without the sandbox beside it, worked`);
}
for (const act of ['hostLink', 'socketInHome', 'socketBeside', 'ownPort', 'internet', 'nameLookup']) check(unboxed[act] === true, `${act}: works without the sandbox in our system, so the sandbox is what refuses it`);
waiting.stdin.end('no\n');
await gone;
windows.close();

title('Out of the sandbox, in our system (recorded, not judged)');
const reach = readFileSync(resolve('scripts/windows/reach.sh'), 'utf8').replaceAll('\r', '');
for (const user of ['factory', 'root']) {
  console.log(`     as ${user}:`);
  show(inside(reach, { user }));
  must(WSL, ['--terminate', 'hyperfactory']);
}

title('The self-test refuses what it must');
const awake = () => spawn(WSL, ['-d', 'hyperfactory', '--exec', 'sleep', '300'], { env, stdio: 'ignore' });
let held = awake();
await pause(2000);
check(inside('mkdir -p /srv/c && mount -t drvfs C: /srv/c && ls /srv/c | head -1\n').code === 0, 'a Windows drive mounted by hand in our system');
refused('with a Windows drive in sight', 'read a Windows drive');
held.kill();
must(WSL, ['--terminate', 'hyperfactory']);
inside("sed -i '/\\[gpu\\]/{n;s/false/true/}' /etc/wsl.conf\n");
must(WSL, ['--terminate', 'hyperfactory']);
note(`with the graphics share on, /usr/lib/wsl holds: ${inside('ls /usr/lib/wsl | tr "\\n" " "\n').out.trim() || 'nothing'}`);
demo('with /usr/lib/wsl there, covered by the sandbox');
inside('rm /opt/hyperfactory/windows-probe.exe\n');
refused('without a Windows program to try', 'only in the private system');
inside('rm /opt/hyperfactory/ready\n');
const inTheWay = hf(['setup']);
show(inTheWay);
check(inTheWay.code === 3 && inTheWay.out.includes('holds your runs') && inside('ls /home/factory/projects | grep -q .\n').code === 0, 'a damaged system with runs in it is not made again unasked');
setUp('asked and agreed, it is made again', '--delete-runs');
check(inside('grep -A1 gpu /etc/wsl.conf\n').out.includes('enabled=false'), 'and it has its settings back');

title('Killed in the middle');
const slow = `const { spawn } = require('node:child_process');
require('node:test')('slow', async () => {
  spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'marker-child'], { detached: true, stdio: 'ignore' }).unref();
  await new Promise((done) => setTimeout(done, 120000));
});
`;
async function killed(what, kill, expect) {
  const { folder, git } = project('slow', slow);
  const child = spawn(join(app, 'hyperfactory-wsl.exe'), ['demo', folder], { env });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const ended = new Promise((done) => child.on('close', done));
  let running = 0;
  for (let i = 0; i < 60 && !running; i++) {
    await pause(1000);
    running = Number(inside("cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' '\\n' | grep -c '^marker-child$' || true\n").out.trim());
  }
  check(running > 0, `${what}: a check is running`);
  kill(child);
  const code = await Promise.race([ended, pause(60_000).then(() => 'still running')]);
  let remaining = left();
  for (let i = 0; i < 20 && remaining; i++) { await pause(500); remaining = left(); }
  check(remaining === 0, `${what}: nothing of ours is left running in Linux (${remaining})`);
  expect(code, out);
  check(git('for-each-ref', 'refs/heads/factory') === '', `${what}: the project has no new branch`);
}
const stopProcesses = (filter) => powershell(`Get-CimInstance Win32_Process -Filter "Name='wsl.exe'" | Where-Object { $_.CommandLine -like '${filter}' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`);
await killed('wsl.exe of the service killed', () => stopProcesses('*src/main.ts*'), (code, out) => {
  show({ out });
  check(code === 1, `the program says so and ends (${code})`);
});
// The one request that is open while a run works: the events. The program must notice, not wait for ever.
await killed('the wsl.exe of one request killed', () => powershell(`Get-CimInstance Win32_Process -Filter "Name='wsl.exe'" | Where-Object { $_.CommandLine -like '*relay.js*' } | Select-Object -First 1 | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`), (code, out) => {
  show({ out });
  check(code === 1, `the program says so and ends (${code})`);
});
await killed('the program killed', (child) => child.kill(), () => {});
demo('a run after both');

title('A full disk');
check(hf(['remove']).code === 0, 'removed');
const room = disk('room', 8000, 'R');
const onIt = { vars: { LOCALAPPDATA: room } };
const fill = (keep) => powershell(`$f = 'R:\\fill'; Remove-Item $f -ErrorAction SilentlyContinue; $n = (New-Object IO.DriveInfo 'R:\\').AvailableFreeSpace - ${keep}MB; fsutil file createnew $f $n`);
// Something else fills the disk while the system is being made.
const making = spawn(join(app, 'hyperfactory-wsl.exe'), ['setup'], { env: { ...env, ...onIt.vars } });
let progress = '';
const made = new Promise((done) => making.on('close', done));
making.stdout.on('data', (d) => { progress += d; });
making.stderr.on('data', (d) => { progress += d; });
for (let i = 0; i < 600 && !progress.includes('Making our private'); i++) await pause(100);
note(fill(1500));
const stopped = await Promise.race([made, pause(600_000).then(() => 'still running')]);
show({ out: progress });
check(stopped === 1 && progress.includes('The disk became almost full'), `a disk that fills during set-up: set-up stops and says so (${stopped})`);
note(`after it: ${registered('hyperfactory') ? 'a whole system' : 'no system'}; ${powershell("'' + [int]((New-Object IO.DriveInfo 'R:\\').AvailableFreeSpace / 1MB)")} MB free`);
check(!registered('hyperfactory'), 'nothing half made stays');
rmSync('R:\\fill', { force: true });
const roomy = hf(['setup'], onIt);
show(roomy);
check(roomy.code === 0, 'set up on a disk of 8 GB');
note(fill(300));
const one = project('project', "require('node:test')('one', () => {});\n");
const none = hf(['demo', one.folder], { ...onIt, input: 'yes\n' });
show(none);
check(none.code === 1 && none.out.includes('MB of the disk'), 'with 300 MB free: one sentence, no run');
note(fill(3500));
const big = project('project', "require('node:test')('fill', () => { const fs = require('node:fs'); const block = Buffer.alloc(1 << 20, 1); const file = fs.openSync('big', 'w'); for (let i = 0; i < 6000; i++) fs.writeSync(file, block); });\n");
const overflow = hf(['demo', big.folder], { ...onIt, input: 'yes\n', timeout: 600_000 });
show(overflow);
check(overflow.code === 1 && overflow.out.includes('The disk is almost full') && big.git('status', '--porcelain') === '', `a check that fills the disk: our system is stopped, the program says so (${overflow.ms} ms) and the project is as it was`);
note(powershell("'free on that disk now: ' + [int]((New-Object IO.DriveInfo 'R:\\').AvailableFreeSpace / 1MB) + ' MB'"));
rmSync('R:\\fill', { force: true });
const after = hf(['setup'], onIt);
show(after);
check(after.code === 0, 'with the space freed, our system starts again as it was');
demo('a run after that', onIt);
check(hf(['remove'], onIt).code === 0 && !registered('hyperfactory'), 'removed after it');

title('Our system, renamed by the person');
setUp('set up');
const rename = (from, to) => powershell(`Get-ChildItem HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss | Where-Object { $_.GetValue('DistributionName') -eq '${from}' } | ForEach-Object { Set-ItemProperty $_.PSPath DistributionName '${to}' }`);
rename('hyperfactory', 'hf-renamed');
const renamed = registered('hf-renamed');
for (const command of [['setup', '--agree'], ['setup', '--delete-runs'], ['stop'], ['remove'], ['demo', join(temp, 'project')]]) {
  const done = hf(command);
  show(done);
  check(done.code === 1 && done.out.includes("keeps its disk in Hyperfactory's folder"), `${command.join(' ')} stops`);
}
check(!!renamed && registered('hf-renamed') === renamed && existsSync(join(data, 'disk', 'ext4.vhdx')) && inside('test -f /opt/hyperfactory/ready\n', { system: 'hf-renamed' }).code === 0, 'it and its disk are as they were');
rename('hf-renamed', 'hyperfactory');
must(WSL, ['--terminate', 'hyperfactory']);
check(hf(['remove']).code === 0 && !registered('hyperfactory'), 'with its name back, it is removed');

title('A system of the same name that we did not make');
must(WSL, ['--import', 'hyperfactory', join(temp, 'theirs'), join(downloads, 'debian.wsl'), '--version', '2']);
must(WSL, ['-d', 'hyperfactory', '-u', 'root', '--exec', 'touch', '/root/theirs']);
const theirs = registered('hyperfactory');
for (const command of [['setup'], ['stop'], ['demo', join(temp, 'project')]]) {
  const done = hf(command);
  show(done);
  check(done.code === 1 && done.out.includes('was not made by Hyperfactory'), `${command[0]} stops`);
}
hf(['remove']);
check(registered('hyperfactory') === theirs && inside('test -f /root/theirs\n').code === 0, 'and it is as it was, after remove too');
must(WSL, ['--unregister', 'hyperfactory']);

title('Removal');
setUp('set up once more');
const others = defaultSystem();
const removed = hf(['remove']);
show(removed);
check(removed.code === 0 && !registered('hyperfactory') && !existsSync(data), 'our system and our folder are gone');
check(!!registered(control) && existsSync(WSL), 'the other system and WSL stay');
check(existsSync(wslconfig) === before.wslconfig && defaultSystem() === others, '.wslconfig and the default system are as they were');
sh(WSL, ['--unregister', control]);

title('Our tests of the Linux sandbox and the service, inside our system');
setUp('set up for the tests');
const tar = join(temp, 'tests.tar');
must('C:\\Windows\\System32\\tar.exe', ['-cf', tar, 'src', 'test', 'package.json', 'tsconfig.json']);
const packed = readFileSync(tar);
const piped = spawnSync(WSL, ['-d', 'hyperfactory', '-u', 'root', '--cd', '/', '--exec', 'tee', '/srv/tests.tar'], { env, input: packed, maxBuffer: 1 << 28 });
check(piped.status === 0, 'the tests are in');
const tests = inside(`set -e
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq && apt-get install -y -qq --no-install-recommends gcc libc6-dev python3 procps >/dev/null
rm -rf /srv/t /srv/factory-tests && mkdir -p /srv/t /srv/factory-tests
tar --no-same-owner -xf /srv/tests.tar -C /srv/t && chown -R factory: /srv/t /srv/factory-tests
cd /srv/t && su factory -c 'FACTORY_TEST_RUNS=1 TMPDIR=/srv/factory-tests PATH=/usr/local/bin:/usr/bin:/bin node --test test/sandbox-linux.test.ts test/attacks-linux.test.ts test/main.test.ts 2>&1'
`);
console.log(tests.out.split('\n').filter((line) => /^\s*(not ok|# (tests|pass|fail|skipped|cancelled))|^✖|^ℹ (tests|pass|fail|skipped|cancelled)/.test(line)).join('\n'));
if (tests.code !== 0) console.log(tests.out.slice(-12000));
check(tests.code === 0, `our tests pass inside our system (${tests.ms} ms)`);
check(hf(['remove']).code === 0 && !registered('hyperfactory'), 'removed at the end');

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
