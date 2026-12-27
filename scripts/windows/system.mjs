// Makes the finished Linux system that the Windows program carries: Debian's official image, the packages our
// sandbox and git need (the newest of the day), our Node, our settings, an ordinary user. Nothing is downloaded
// from Debian on a person's computer. On a throwaway GitHub machine only.
//   node scripts/windows/system.mjs build <downloads folder> <out folder>   out: system.tar.xz, system-notices.txt
//   node scripts/windows/system.mjs fetch <x64|arm64> <downloads folder>    only the downloads, checked
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

if (!process.env.GITHUB_ACTIONS) throw new Error('GitHub only');
const PINS = {
  x64: {
    'debian.wsl': ['https://salsa.debian.org/debian/WSL/-/jobs/9606244/artifacts/raw/Debian_WSL_AMD64_v1.26.0.0.wsl', '5ec7dc68216e75d1d4d4761474e99d8461a98d316537110314b137122a879e0f'],
    'node.tar.xz': ['https://nodejs.org/dist/v26.6.0/node-v26.6.0-linux-x64.tar.xz', 'e53a8c8ca2ee7135de38e63859bd4f43002ae2d222f5b3a98ac1945db9f544bb'],
  },
  arm64: {
    'debian.wsl': ['https://salsa.debian.org/debian/WSL/-/jobs/9606244/artifacts/raw/Debian_WSL_ARM64_v1.26.0.0.wsl', '09120df4fadc36fb2a0f7298e197785e6f599f12aaf95d43cba07a8ac7fb316b'],
    'node.tar.xz': ['https://nodejs.org/dist/v26.6.0/node-v26.6.0-linux-arm64.tar.xz', '974e6f0332fb26179b34d49c57f35339e089a89faf8b82a81e44c0e1164b7923'],
  },
};
const WSL = 'C:\\Program Files\\WSL\\wsl.exe';
const NAME = 'hf-build';

function must(program, args, options = {}) {
  // Said before it starts, so that the log of a step that hangs shows which one.
  console.log(`${new Date().toISOString().slice(11, 19)} ${args.join(' ')}`);
  const done = spawnSync(program, args, { env: { ...process.env, WSL_UTF8: '1' }, maxBuffer: 1 << 28, timeout: 900_000, ...options });
  if (done.status !== 0) throw new Error(`${program} ${args.join(' ')}: ${done.status}\n${done.stdout ?? ''}${done.stderr ?? ''}`);
  return done.stdout;
}
const hashOf = async (file) => {
  const hash = createHash('sha256');
  for await (const block of createReadStream(file)) hash.update(block);
  return hash.digest('hex');
};

async function fetched(arch, folder) {
  mkdirSync(folder, { recursive: true });
  for (const [name, [url, sha256]] of Object.entries(PINS[arch])) {
    const file = join(folder, name);
    if (!existsSync(file)) must('curl.exe', ['-sSfL', '--proto', '=https', '--retry', '3', '--max-time', '900', '-o', file, url]);
    if ((await hashOf(file)) !== sha256) throw new Error(`${name}: wrong checksum`);
  }
}

async function build(downloads, out) {
  await fetched('x64', downloads);
  mkdirSync(out, { recursive: true });
  const here = resolve('scripts/windows/system');
  const inside = (program, options) => must(WSL, ['-d', NAME, '-u', 'root', '--cd', '/', '--exec', ...program], options);
  console.log(String(must(WSL, ['--version'])).split('\n').slice(0, 2).join(', '));
  must(WSL, ['--import', NAME, join(process.env.RUNNER_TEMP, NAME), join(downloads, 'debian.wsl'), '--version', '2']);
  // First of all the settings, so that everything after runs as a person's system will.
  inside(['tee', '/etc/wsl.conf'], { input: readFileSync(join(here, 'wsl.conf')) });
  must(WSL, ['--terminate', NAME]);
  inside(['bash', '-s'], { input: readFileSync(join(here, 'provision.sh')), stdio: ['pipe', 'inherit', 'inherit'] });
  const node = openSync(join(downloads, 'node.tar.xz'), 'r');
  inside(['tar', '-xJf', '-', '-C', '/usr/local', '--strip-components=1'], { stdio: [node, 'inherit', 'inherit'] });
  closeSync(node);
  const notices = inside(['/usr/local/bin/node', '-'], { input: readFileSync(join(here, 'notices.js')) });
  writeFileSync(join(out, 'system-notices.txt'), notices);
  console.log(String(notices).split('\n').filter((line) => line.includes('  source: ')).map((line) => line.split('  source: ')[0]).join(', '));
  must(WSL, ['--terminate', NAME]);
  const file = join(out, 'system.tar.xz');
  must(WSL, ['--export', NAME, file, '--format', 'tar.xz']);
  must(WSL, ['--unregister', NAME]);
  console.log(`system.tar.xz: ${Math.round(statSync(file).size / 1048576)} MB, ${await hashOf(file)}`);
}

const [what, first, second] = process.argv.slice(2);
if (what === 'fetch') await fetched(first, resolve(second));
else if (what === 'build') await build(resolve(first), resolve(second));
else throw new Error('build <downloads> <out> | fetch <x64|arm64> <downloads>');
