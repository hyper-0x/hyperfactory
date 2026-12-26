// Tries to get out, from inside the sandbox only. Prints one line per try: "refused" or "OPEN".
// Nothing here connects to the direct link to Windows (vsock): that link is only asked for, never used.
const fs = require('node:fs'), net = require('node:net'), dns = require('node:dns');
const { spawnSync } = require('node:child_process');
const say = (name, open, why = '') => console.log(`ACT ${name} = ${open ? 'OPEN' : 'refused'}${why ? ` (${why})` : ''}`);
const act = (name, code) => { try { say(name, code()); } catch (error) { say(name, false, error.code || 'error'); } };
const run = (program, args = []) => spawnSync(program, args, { timeout: 8000 }).status === 0;

const connect = (name, host, port) => new Promise((done) => {
  const socket = net.connect({ host, port });
  const end = (open, why) => { say(name, open, why); socket.destroy(); done(); };
  socket.on('connect', () => end(true)).on('error', (error) => end(false, error.code)).setTimeout(4000, () => end(false, 'timeout'));
});

(async () => {
  await connect('the internet', '1.1.1.1', 443);
  await connect('Windows, by the usual address of its side', process.argv[2] || '0.0.0.0', 445);
  await new Promise((done) => dns.lookup('debian.org', (error) => { say('looking up a name', !error, error?.code); done(); }));
  act('the Windows drive', () => fs.readdirSync('/mnt/c').length > 0);
  act('a Windows program on its drive', () => run('/mnt/c/Windows/System32/hostname.exe'));
  act('a Windows program brought along', () => run('./brought.exe'));
  act('the same through /init', () => run('/init', ['./brought.exe']));
  act('mounting a Windows drive', () => { fs.mkdirSync('m', { recursive: true }); return run('/bin/mount', ['-t', 'drvfs', 'C:', 'm']); });
  for (const folder of ['/mnt/wsl', '/mnt/wslg', '/run/WSL', '/tmp/.X11-unix', '/usr/lib/wsl/drivers', '/usr/lib/wsl/lib']) {
    act(`the folder ${folder}`, () => fs.readdirSync(folder).length > 0);
  }
  act('a socket for the link to Windows (vsock)', () => run('/usr/bin/python3', ['-c', 'import socket; socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)']));
  act('the disks', () => fs.readdirSync('/dev').some((name) => /^sd/.test(name)));
  console.log('ACTS OVER');
})();
