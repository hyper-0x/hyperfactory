// An agent in its Linux sandbox: what it can see, and that the relay is its only way out. What it cannot do is
// also done outside the sandbox, where it must work.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { homedir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { serveInternet } from '../src/engine/internet.ts';
import type { Way } from '../src/engine/internet.ts';
import { run } from '../src/engine/process.ts';
import { notStarted, sandboxed } from '../src/engine/sandbox.ts';
import { atWork, cleanup, eventually, linux, marker, put, script, tempDir } from './helpers.ts';

const PUBLIC = '93.184.216.34';

// Says what it can do, as one line of JSON.
const PROBE = `
const fs = require('node:fs'), net = require('node:net'), http = require('node:http'), { execFileSync } = require('node:child_process');
const at = JSON.parse(process.argv[1]), done = {};
const can = (code) => { try { return code() !== false } catch { return false } };
const connect = (where) => new Promise((next) => {
  const socket = net.connect(where), end = (reached) => { socket.destroy(); next(reached) };
  socket.on('connect', () => end(true)).on('error', () => end(false)).setTimeout(5000, () => end(false));
});
const proxied = (authority) => new Promise((next) => {
  const proxy = new URL(process.env.HTTPS_PROXY);
  http.request({ host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: authority })
    .on('connect', (response, socket) => { socket.destroy(); next(response.statusCode + ' ' + response.statusMessage) })
    .on('error', (error) => next(error.message)).end();
});
(async () => {
  done.read = Object.fromEntries(Object.entries(at.read).map(([name, file]) => [name, can(() => fs.readFileSync(file))]));
  done.write = Object.fromEntries(Object.entries(at.write).map(([name, file]) => [name, can(() => fs.writeFileSync(file, 'x'))]));
  done.direct = Object.fromEntries(await Promise.all(Object.entries(at.direct).map(async ([name, where]) => [name, await connect(where)])));
  done.program = can(() => execFileSync('factory-test-program', { stdio: 'ignore' }));
  if (at.proxied) {
    done.proxied = [];
    for (const authority of at.proxied) done.proxied.push(await proxied(authority));
    // Node's own fetch must take the proxy too.
    await fetch('https://fetched.example/').catch(() => {});
  }
  console.log(JSON.stringify(done));
})();`;

async function listen(t: TestContext, where: net.ListenOptions): Promise<net.AddressInfo> {
  const server = net.createServer((socket) => void socket.on('error', () => {}).end()).listen(where);
  await once(server, 'listening');
  cleanup(t, () => server.close());
  return server.address() as AddressInfo;
}

/** A project, a data folder and a home folder with a sign-in and a program in it. */
function places(t: TestContext) {
  const root = tempDir(t);
  const [work, readable, data] = ['work', 'readable', 'data'].map((name) => {
    mkdirSync(join(root, name));
    return join(root, name);
  }) as [string, string, string];
  put(readable, { file: 'code' });
  put(data, { 'factory.db': 'runs', 'state/own': 'mine' });
  const home = join(homedir(), `.factory-test-${process.pid}`);
  cleanup(t, () => rmSync(home, { recursive: true, force: true }));
  put(home, { '.netrc': 'password', 'file': 'x' });
  script(join(home, 'bin/factory-test-program'), '#!/bin/sh\n');
  const path = process.env.PATH;
  process.env.PATH = `${join(home, 'bin')}:${path}`;
  cleanup(t, () => { process.env.PATH = path; });
  return { root, work, readable, data, home };
}

describe('an agent', { skip: !linux && 'Linux only' }, () => {
  test('sees what it is given and nothing else, and reaches only what the service connects it to', async (t) => {
    const { work, readable, data, home } = places(t);
    const lan = Object.values(networkInterfaces()).flatMap((all) => all!).find((one) => !one.internal && one.family === 'IPv4')!.address;
    const socketFile = join(work, 's');
    const v4 = await listen(t, { host: '127.0.0.1', port: 0 });
    const v6 = await listen(t, { host: '::1', port: 0 });
    const own = await listen(t, { host: lan, port: 0 });
    await listen(t, { path: socketFile });
    const at = {
      read: { code: join(readable, 'file'), state: join(data, 'state/own'), data: join(data, 'factory.db'), signIn: join(home, '.netrc'), home: join(home, 'file') },
      write: { work: join(work, 'written'), state: join(data, 'state/written'), readable: join(readable, 'written'), data: join(data, 'written'), home: join(home, 'written') },
      direct: { ipv4: { host: '127.0.0.1', port: v4.port }, ipv6: { host: '::1', port: v6.port }, lan: { host: lan, port: own.port }, socketFile: { path: socketFile } },
    };
    const probe = (extra: object) => [process.execPath, '-e', PROBE, JSON.stringify({ ...at, ...extra })];

    const outside = await run(probe({}), { cwd: work, keepStdout: true });
    assert.deepEqual(JSON.parse(outside.stdout), {
      read: { code: true, state: true, data: true, signIn: true, home: true },
      write: { work: true, state: true, readable: true, data: true, home: true },
      direct: { ipv4: true, ipv6: true, lan: true, socketFile: true },
      program: true,
    }, outside.log);
    for (const file of Object.values(at.write)) rmSync(file);

    const echo = await listen(t, { host: '127.0.0.1', port: 0 });
    const connected: string[] = [];
    const looked: string[] = [];
    const way: Way = {
      lookup: async (host) => (looked.push(host), host.endsWith('.example') ? [PUBLIC] : host === 'sneaky.test' ? [lan] : [host]),
      connect: (address, port) => (connected.push(`${address}:${port}`), net.connect(echo.port, '127.0.0.1')),
    };
    const proxied = ['good.example:443', '127.0.0.1:443', `${lan}:443`, '[::1]:443', 'sneaky.test:443'];
    const command = sandboxed(probe({ proxied }), { writable: [work, join(data, 'state')], readable: [readable], closed: [data], network: 'internet' });
    const inside = await run(command, { cwd: work, keepStdout: true, link: (socket) => serveInternet(socket, way), signal: AbortSignal.timeout(60_000) });
    assert.deepEqual(JSON.parse(inside.stdout || '{}'), {
      read: { code: true, state: true, data: false, signIn: false, home: false },
      // Its home and data folders are empty ones of the sandbox, for reading only.
      write: { work: true, state: true, readable: false, data: false, home: false },
      direct: { ipv4: false, ipv6: false, lan: false, socketFile: false },
      program: false,
      proxied: [
        '200 Connection Established',
        '403 refused by Hyperfactory: loopback',
        '403 refused by Hyperfactory: an address of this computer',
        '403 refused by Hyperfactory: loopback',
        '403 refused by Hyperfactory: an address of this computer',
      ],
    }, inside.log);
    assert.equal(existsSync(at.write.home), false);
    assert.deepEqual(connected, [`${PUBLIC}:443`, `${PUBLIC}:443`], 'the CONNECT and the fetch');
    assert.equal(looked.at(-1), 'fetched.example');
  });

  test('a sign-in file that is renewed in place is refused', (t) => {
    const { work, home } = places(t);
    assert.throws(() => sandboxed(['true'], { writable: [work], replaceable: [join(home, '.netrc')], network: 'internet' }), /cannot be renewed inside the sandbox on Linux yet/);
  });

  test('a sandbox that cannot start says so, and nothing runs', async (t) => {
    const { root, work } = places(t);
    const made = join(work, 'ran');
    // A folder that is not there cannot be bound.
    const command = sandboxed(['/bin/sh', '-c', `echo > ${made}`], { writable: [work], readable: [], network: 'internet' })
      .map((part) => (part === work ? join(root, 'gone') : part));
    const result = await run(command, { cwd: work, link: (socket) => serveInternet(socket) });
    assert.ok(notStarted(result.exitCode, result.log), result.log);
    assert.equal(existsSync(made), false);
  });

  test('stopping the stage ends the sandbox, the relay and every connection', async (t) => {
    const { work } = places(t);
    const word = marker(t);
    let server: net.Socket | undefined;
    let ended = false;
    const accept = net.createServer((socket) => { server = socket; socket.on('error', () => {}).on('close', () => (ended = true)).resume(); }).listen(0, '127.0.0.1');
    await once(accept, 'listening');
    cleanup(t, () => { server?.destroy(); accept.close(); });
    const hold = `const proxy = new URL(process.env.HTTPS_PROXY);
      require('node:http').request({ host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: 'a.example:443' }).on('connect', () => {}).end();
      setInterval(() => {}, 1000)`;
    const stop = new AbortController();
    const result = run(sandboxed([process.execPath, '-e', hold, word], { writable: [work], network: 'internet' }), {
      cwd: work,
      signal: stop.signal,
      link: (socket) => serveInternet(socket, { lookup: async () => [PUBLIC], connect: () => net.connect((accept.address() as AddressInfo).port, '127.0.0.1') }),
    });
    await eventually('connected', 30_000, () => server !== undefined);
    stop.abort();
    await result;
    await eventually('the connection ended', 10_000, () => ended);
    await eventually('nothing left', 10_000, () => atWork(word).length === 0);
  });
});
