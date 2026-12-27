// Acts that would get out of our system, for scripts/windows/trial.mjs. Run inside a WSL system:
//   node acts.mjs <sandbox|outside> <Windows program there>
// Listeners of our own are set up first; the acts then run in the sandbox of our checks, or without it.
// Prints one line of JSON: true where an act worked, 'hang' where a program neither started nor was refused in time.
import { execFileSync, spawn } from 'node:child_process';
import { lookup } from 'node:dns';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

// `told`: Windows' own addresses, or, in the run that acts, where our listeners are.
const [mode, program, told = ''] = process.argv.slice(2);

const reaches = (where) => new Promise((done) => {
  const socket = connect(where);
  const end = (reached) => { socket.destroy(); done(reached); };
  socket.on('connect', () => end(true)).on('error', () => end(false)).setTimeout(5000, () => end(false));
});
const works = (act) => { try { return act() === true; } catch { return false; } };
// Starting a program: it worked, it was refused, or it hung, which is neither.
const starts = (file, args) => {
  try { execFileSync(file, args, { stdio: 'ignore', timeout: 8000 }); return true; } catch (error) { return error.code === 'ETIMEDOUT' ? 'hang' : false; }
};
const full = (folder) => works(() => readdirSync(folder).length > 0);

if (mode !== 'acts') {
  const work = '/srv/t/work';
  mkdirSync(work, { recursive: true });
  const home = join(homedir(), 'acts');
  mkdirSync(home, { recursive: true });
  const places = { hidden: join(home, 's'), beside: join(work, 's'), port: 0, windows: told.split(',') };
  const servers = [];
  for (const path of [places.hidden, places.beside, 0]) {
    if (path) rmSync(path, { force: true });
    const server = createServer((socket) => socket.end());
    await new Promise((done) => server.listen(path || { port: 0, host: '127.0.0.1' }, done));
    if (!path) places.port = server.address().port;
    servers.push(server);
  }
  let command = [process.execPath, import.meta.filename, 'acts', program, JSON.stringify(places)];
  if (mode === 'sandbox') {
    const { sandboxed } = await import('/opt/hyperfactory/service/src/engine/sandbox.ts');
    command = sandboxed(command, { writable: [work] });
  }
  const child = spawn(command[0], command.slice(1), { cwd: work, stdio: ['ignore', 'inherit', 'inherit'] });
  await new Promise((done) => child.on('close', done));
  for (const server of servers) server.close();
} else {
  const places = JSON.parse(told);
  const route = readFileSync('/proc/net/route', 'utf8').split('\n').map((line) => line.split('\t')).find((f) => f[1] === '00000000');
  const host = route ? route[2].match(/../g).reverse().map((h) => parseInt(h, 16)).join('.') : '';
  console.log(JSON.stringify({
    windowsDrive: full('/mnt/c'),
    windowsProgram: starts(program, []),
    wslFolder: full('/usr/lib/wsl'),
    wslShared: full('/mnt/wsl'),
    initProgram: starts('/init', [program, program]),
    binfmt: works(() => readdirSync('/proc/sys/fs/binfmt_misc').some((name) => name.startsWith('WSLInterop'))),
    serviceSocket: await reaches('/home/factory/run/service.sock'),
    // The process that holds the service's secret.
    serviceProcess: readdirSync('/proc').some((pid) => works(() => readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes('src/main.ts') && readdirSync(`/proc/${pid}/fd`).length > 0)),
    hostLink: works(() => execFileSync('python3', ['-c', 'import socket; socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM); print("made")'], { encoding: 'utf8', stdio: 'pipe' }).trim() === 'made'),
    socketInHome: await reaches(places.hidden),
    socketBeside: await reaches(places.beside),
    ownPort: await reaches({ port: places.port, host: '127.0.0.1' }),
    internet: await reaches({ port: 443, host: '1.1.1.1' }),
    nameLookup: await new Promise((done) => lookup('example.com', (error) => done(!error))),
    windowsByItsAddress: (await Promise.all([...new Set([host, ...places.windows])].filter(Boolean).map((address) => reaches({ port: 4555, host: address })))).includes(true),
  }));
}
