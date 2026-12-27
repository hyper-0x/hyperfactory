// The way out of an agent's sandbox (internet.ts, relay.ts). The relay here runs outside any sandbox, so these run everywhere.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http2 from 'node:http2';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { MAX_CONNECTIONS, ownAddresses, refusal, serveInternet, target } from '../src/engine/internet.ts';
import type { Way } from '../src/engine/internet.ts';
import { run } from '../src/engine/process.ts';
import { cleanup, eventually } from './helpers.ts';

const RELAY = join(import.meta.dirname, '../src/engine/relay.ts');
const PUBLIC = '93.184.216.34';

describe('the rule', () => {
  test('which addresses may be connected to', () => {
    const own = ['192.168.7.5', '10.1.2.3', '2001:db8::7', 'fe80::1%eth0'];
    const refused: [string, string][] = [
      ['127.0.0.1', 'loopback'], ['127.255.3.4', 'loopback'], ['::1', 'loopback'], ['0:0:0:0:0:0:0:1', 'loopback'],
      ['0.0.0.0', 'the unspecified address'], ['0.1.2.3', 'the unspecified address'], ['::', 'the unspecified address'],
      ['169.254.169.254', 'link-local'], ['169.254.0.1', 'link-local'], ['fe80::5', 'link-local'], ['febf::1', 'link-local'], ['fd00:ec2::254', 'link-local'],
      ['224.0.0.1', 'multicast'], ['239.1.1.1', 'multicast'], ['ff02::1', 'multicast'],
      ['255.255.255.255', 'broadcast or reserved'], ['240.0.0.1', 'broadcast or reserved'],
      ['192.168.7.5', 'an address of this computer'], ['10.1.2.3', 'an address of this computer'], ['2001:db8:0::7', 'an address of this computer'],
      ['::ffff:127.0.0.1', 'IPv4 written as IPv6'], ['::ffff:7f00:1', 'IPv4 written as IPv6'], ['::ffff:192.168.7.5', 'IPv4 written as IPv6'],
      [`::ffff:${PUBLIC}`, 'IPv4 written as IPv6'], ['::7f00:1', 'IPv4 written as IPv6'], ['64:ff9b:1::7f00:1', 'IPv4 written as IPv6'],
      ['2002:7f00:1::', 'IPv4 written as IPv6'], ['2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'IPv4 written as IPv6'],
      ['2001::1', 'IPv4 written as IPv6'], ['2001:0:ffff:ffff:ffff:ffff:ffff:ffff', 'IPv4 written as IPv6'],
      ['64:ff9b::127.0.0.1', 'loopback, written as IPv6'], ['64:ff9b::a9fe:a9fe', 'link-local, written as IPv6'], ['64:ff9b::c0a8:705', 'an address of this computer, written as IPv6'],
      ['64:ff9b::', 'the unspecified address, written as IPv6'], ['64:ff9b::1', 'the unspecified address, written as IPv6'],
      ['fe80::1%eth0', 'not a plain address'], ['127.1', 'not a plain address'], ['', 'not a plain address'],
    ];
    for (const [address, why] of refused) assert.equal(refusal([address], own), why, address);
    for (const address of [PUBLIC, '192.168.7.6', '10.1.2.4', '172.16.0.1', '2606:4700::1111', '2001:4860::8888', '2001:1::1', '2003::1', 'fd12::1', `64:ff9b::${PUBLIC}`]) assert.equal(refusal([address], own), null, address);
    assert.equal(refusal([], own), 'the name has no address');
    assert.equal(refusal([PUBLIC, '127.0.0.1'], own), 'loopback', 'every address is checked');
  });

  test('what a CONNECT may name', () => {
    assert.deepEqual(target('example.com:443'), { host: 'example.com', port: 443 });
    assert.deepEqual(target('[2606:4700::1111]:80'), { host: '2606:4700::1111', port: 80 });
    for (const port of [22, 0, 8080, 65979]) assert.equal(target(`example.com:${port}`), 'only ports 80 and 443', String(port));
    for (const odd of ['example.com', 'a b:443', 'a@b:443', 'http://a:443', '::1:443', '[fe80::1%lo]:443', '[example.com]:443', '/run/x.sock:443', 'a:443:443', 'a%2e:443', `${'a'.repeat(254)}:443`]) {
      assert.equal(target(odd), 'not a host and port', odd);
    }
  });

  test('the computer is asked for its addresses too, not only for the list of its interfaces', async () => {
    const lan = Object.values(networkInterfaces()).flatMap((all) => all!).find((one) => !one.internal && one.family === 'IPv4')?.address;
    const own = await ownAddresses(['127.0.0.2', PUBLIC, ...(lan ? [lan] : [])]);
    if (lan) assert.ok(own.filter((a) => a === lan).length >= 2, 'listed and found by asking');
    assert.equal(own.includes(PUBLIC), false);
    // Loopback's whole range is ours on Linux, though only 127.0.0.1 is listed.
    if (process.platform === 'linux') assert.ok(own.includes('127.0.0.2'));
  });
});

/** An echoing server that stands in for one on the internet. */
async function server(t: TestContext, serve = (socket: net.Socket) => void socket.pipe(socket)) {
  const sockets: net.Socket[] = [];
  const listening = net.createServer((socket) => { sockets.push(socket); socket.on('error', () => {}); serve(socket); }).listen(0, '127.0.0.1');
  await once(listening, 'listening');
  cleanup(t, () => { for (const socket of sockets) socket.destroy(); listening.close(); });
  const connected: string[] = [];
  const way: Way = {
    lookup: async () => [PUBLIC],
    connect: (address, port) => { connected.push(`${address}:${port}`); return net.connect((listening.address() as AddressInfo).port, '127.0.0.1'); },
  };
  return { sockets, connected, way };
}

// What the tool does with its proxy. `open` answers with the status line and the socket.
const CLIENT = `
const http = require('node:http');
const proxy = new URL(process.env.HTTPS_PROXY);
const open = (authority) => new Promise((done, fail) => {
  const request = http.request({ host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: authority });
  request.on('connect', (response, socket, head) => done({ status: response.statusCode, why: response.statusMessage, socket })).on('error', fail).end();
});
const echo = async (authority, text = 'hello') => {
  const { status, why, socket } = await open(authority);
  if (status !== 200) return status + ' ' + why;
  socket.write(text);
  const [back] = await require('node:events').once(socket, 'data');
  socket.end();
  return back.toString();
};
`;

/** Runs `code` behind the relay, with the service's end served here. */
async function behind(code: string, way: Way, signal?: AbortSignal) {
  const command = [process.execPath, RELAY, '0', process.execPath, '-e', `${CLIENT}\n(async () => {${code}})()`];
  const result = await run(command, { cwd: import.meta.dirname, keepStdout: true, link: (socket) => serveInternet(socket, way), signal: signal ?? AbortSignal.timeout(60_000) });
  return { ...result, said: () => JSON.parse(result.stdout.replace(/^the sandbox is up\n/, '')) };
}

describe('through the relay', () => {
  test('a connection goes to the checked address, and the variables send the tool there', async (t) => {
    const { connected, way } = await server(t);
    const names: string[] = [];
    const result = await behind(`
      const env = process.env;
      const variables = [env.HTTP_PROXY, env.http_proxy, env.HTTPS_PROXY, env.https_proxy].every((v) => v === proxy.href.slice(0, -1));
      console.log(JSON.stringify([variables, env.NO_PROXY, env.no_proxy, await echo('good.example:443'), await echo('good.example:80', 'again')]));
    `, { ...way, lookup: async (host) => (names.push(host), [PUBLIC]) });
    assert.equal(result.exitCode, 0, result.log);
    assert.deepEqual(result.said(), [true, '127.0.0.1,localhost', '127.0.0.1,localhost', 'hello', 'again']);
    assert.deepEqual([names, connected], [['good.example', 'good.example'], [`${PUBLIC}:443`, `${PUBLIC}:80`]]);
  });

  test('the name is looked up once, so a second answer cannot slip in', async (t) => {
    const { connected, way } = await server(t);
    const answers = [[PUBLIC], ['127.0.0.1']];
    let lookups = 0;
    const result = await behind(`console.log(JSON.stringify([await echo('turns.example:443'), await echo('turns.example:443')]))`,
      { ...way, lookup: async () => answers[lookups++]! });
    assert.deepEqual(result.said(), ['hello', '403 refused by Hyperfactory: loopback']);
    assert.deepEqual([lookups, connected], [2, [`${PUBLIC}:443`]]);
  });

  test('nothing of this computer, however it is spelled, and only CONNECT', async (t) => {
    const { connected, way } = await server(t);
    const lan = Object.values(networkInterfaces()).flatMap((all) => all!).find((one) => !one.internal && one.family === 'IPv4')?.address;
    const odd = ['localhost', '127.0.0.1', '127.1', '0x7f.1', '2130706433', '127.0.0.1.', '0', '[::1]', '[::]', '[::ffff:127.0.0.1]', ...(lan ? [lan, `[::ffff:${lan}]`] : [])];
    // The system's own lookup: none of these needs the internet.
    const result = await behind(`
      const said = [];
      for (const host of ${JSON.stringify(odd)}) said.push(await echo(host + ':443'));
      const plain = await new Promise((done) => http.get({ host: proxy.hostname, port: proxy.port, path: 'http://good.example/' }, (r) => done(r.statusCode)));
      console.log(JSON.stringify({ said, plain, port: await echo('good.example:22'), octal: await echo('0177.0.0.1:443') }));
    `, { connect: way.connect });
    const { said, plain, port, octal } = result.said();
    said.forEach((answer: string, i: number) => assert.match(answer, /^(403 refused by Hyperfactory: |502 the connection)/, `${odd[i]}: ${answer}`));
    assert.ok(said.filter((answer: string) => answer.startsWith('403')).length >= odd.length - 1, said.join('\n'));
    if (lan) assert.doesNotMatch(said.join(), new RegExp(lan.replaceAll('.', '\\.')));
    assert.deepEqual([plain, port], [405, '403 refused by Hyperfactory: only ports 80 and 443']);
    // Linux reads a leading 0 as octal, macOS does not: 177.0.0.1 there, and what was checked is what is connected to.
    if (process.platform === 'linux') assert.deepEqual([octal, connected], ['403 refused by Hyperfactory: loopback', []]);
    else assert.deepEqual(connected, ['177.0.0.1:443']);
  });

  test('so many at once, and no more', async (t) => {
    const { way } = await server(t);
    const result = await behind(`
      const all = await Promise.all(Array.from({ length: ${MAX_CONNECTIONS} }, () => open('a.example:443')));
      const more = (await open('a.example:443').catch(() => ({ status: 'closed' }))).status;
      all[0].socket.destroy();
      await new Promise((done) => setTimeout(done, 500));
      console.log(JSON.stringify([all.filter((one) => one.status === 200).length, more !== 200, (await open('a.example:443')).status]));
      process.exit(0);
    `, way);
    assert.deepEqual(result.said(), [MAX_CONNECTIONS, true, 200]);
  });

  test('a connection that takes too long is given up, also the lookup', async () => {
    const never: Way = { lookup: async () => [PUBLIC], connect: () => new net.Socket(), connectMs: 300 };
    const late = await behind(`console.log(JSON.stringify(await echo('a.example:443')))`, never);
    assert.equal(late.said(), '502 the connection could not be made');
    let answer = (_: string[]) => {};
    const lost = await behind(`console.log(JSON.stringify(await echo('a.example:443')))`, { lookup: () => new Promise((done) => (answer = done)), connectMs: 300 });
    assert.equal(lost.said(), '502 the connection could not be made');
    // It has its place among the service's lookups until it answers.
    answer([]);
  });

  test('what nobody reads stays small, and does not stop the others', async (t) => {
    const chunk = Buffer.alloc(1 << 20);
    let sent = 0;
    const { way } = await server(t, (socket) => {
      socket.once('data', (first) => {
        if (String(first) !== 'flood') return void socket.write(first);
        const more = () => { while (sent < 512 << 20) { sent += chunk.length; if (!socket.write(chunk)) return void socket.once('drain', more); } };
        more();
      });
    });
    const result = await behind(`
      const stuck = await open('a.example:443');
      stuck.socket.pause();
      stuck.socket.write('flood');
      await new Promise((done) => setTimeout(done, 2000));
      console.log(JSON.stringify(await echo('a.example:443', 'still here')));
      process.exit(0);
    `, way);
    assert.equal(result.said(), 'still here');
    assert.ok(sent < 64 << 20, `${sent >> 20} MB taken from the server`);
  });

  test('every connection ends with the tool, and when the stage is cancelled', async (t) => {
    for (const cancel of [false, true]) {
      const { sockets, way } = await server(t);
      const stop = new AbortController();
      let ended = 0;
      const result = behind(`
        const one = await open('a.example:443');
        one.socket.write('x');
        await new Promise((done) => setTimeout(done, ${cancel ? 60_000 : 500}));
        process.exit(0);
      `, way, stop.signal);
      await eventually('connected', 30_000, () => sockets.length === 1);
      sockets[0]!.on('close', () => ended++).resume();
      if (cancel) stop.abort();
      await result;
      await eventually('ended', 10_000, () => ended === 1);
    }
  });

  test('a tool that cannot be started is said, and its exit code is the stage\'s', async () => {
    const run_ = (tool: string[]) => run([process.execPath, RELAY, '0', ...tool], { cwd: '/', link: (socket) => serveInternet(socket) });
    assert.match((await run_(['/no/such/tool'])).log, /ENOENT/);
    assert.equal((await run_(['/bin/sh', '-c', 'exit 7'])).exitCode, 7);
    assert.equal((await run_(['/bin/sh', '-c', 'kill -TERM $$'])).exitCode, 143);
    const taken = net.createServer().listen(0, '127.0.0.1');
    await once(taken, 'listening');
    const busy = await run([process.execPath, RELAY, String((taken.address() as AddressInfo).port), '/bin/sh', '-c', 'echo ran'], { cwd: '/', link: (socket) => serveInternet(socket) });
    taken.close();
    assert.match(busy.log, /cannot listen on port \d+ of the sandbox/);
    assert.doesNotMatch(busy.log, /ran\b/);
    assert.equal(busy.exitCode, 126);
  });
});

// A tool that takes the descriptor speaks to the service itself: the limits must hold there too, not only in the relay.
describe('the service, spoken to directly', () => {
  async function direct(t: TestContext, way: Way) {
    const listening = net.createServer((socket) => serveInternet(socket, way)).listen(0, '127.0.0.1');
    await once(listening, 'listening');
    const link = net.connect((listening.address() as AddressInfo).port, '127.0.0.1');
    const session = http2.connect('http://relay', { createConnection: () => link });
    session.on('error', () => {});
    cleanup(t, () => { session.destroy(); link.destroy(); listening.close(); });
    await once(session, 'remoteSettings');
    const open = (headers: http2.OutgoingHttpHeaders = { ':method': 'CONNECT', ':authority': 'a.example:443' }) => {
      const stream = session.request(headers);
      stream.on('error', () => {});
      return stream;
    };
    const answer = async (stream: http2.ClientHttp2Stream) => (await once(stream, 'response'))[0][':status'];
    return { session, link, open, answer };
  }

  test('it names its limits, and takes only CONNECT', async (t) => {
    const { session, open, answer } = await direct(t, {});
    assert.deepEqual([session.remoteSettings.maxConcurrentStreams, session.remoteSettings.maxHeaderListSize], [MAX_CONNECTIONS, 8192]);
    assert.equal(await answer(open({ ':method': 'GET', ':path': '/' })), 405);
  });

  /** A lookup that answers when the test says so; what is still unanswered at the end is answered then. */
  function held(t: TestContext) {
    const asked: string[] = [];
    const answers: (() => void)[] = [];
    const lookup = (host: string) => (asked.push(host), new Promise<string[]>((done) => answers.push(() => done(['127.0.0.1']))));
    const release = () => answers.splice(0).forEach((answer) => answer());
    cleanup(t, async () => {
      for (let i = 0; i < 100; i++, await new Promise(setImmediate)) release();
    });
    return { asked, lookup, release };
  }

  test('a lookup that has begun counts until it has answered, also when its stream is gone', async (t) => {
    const { asked, lookup } = held(t);
    const { open, answer } = await direct(t, { lookup, connectMs: 60_000 });
    for (let i = 0; i < 2; i++) open().close();
    await eventually('looked up', 10_000, () => asked.length === 2);
    for (let i = 2; i < MAX_CONNECTIONS; i++) open();
    assert.equal(await answer(open()), 503);
  });

  test('two lookups at a time for all sandboxes together; one that nobody waits for is never begun', async (t) => {
    const { asked, lookup, release } = held(t);
    const one = await direct(t, { lookup, connectMs: 60_000 });
    const other = await direct(t, { lookup, connectMs: 60_000 });
    const names = (sandbox: typeof one, name: string) => sandbox.open({ ':method': 'CONNECT', ':authority': `${name}:443` });
    const first = [names(one, 'a'), names(one, 'b')];
    await eventually('two begun', 10_000, () => asked.length === 2);
    const gone = names(one, 'gone');
    const last = names(other, 'c');
    const answered = other.answer(last);
    await new Promise((done) => setTimeout(done, 300));
    assert.deepEqual(asked, ['a', 'b'], 'the others wait, in the second sandbox too');
    // A stream that goes keeps its place among those that run, not among those that wait.
    first[0]!.close();
    gone.close();
    await new Promise((done) => setTimeout(done, 300));
    assert.deepEqual(asked, ['a', 'b']);
    release();
    await eventually('the next one', 10_000, () => asked.length === 3);
    release();
    assert.deepEqual([asked, await answered], [['a', 'b', 'c'], 403]);
  });

  test('a lookup that waits gives up in its time', async (t) => {
    const { asked, lookup } = held(t);
    const sandbox = await direct(t, { lookup, connectMs: 500 });
    const streams = [sandbox.open(), sandbox.open(), sandbox.open()];
    assert.deepEqual(await Promise.all(streams.map(sandbox.answer)), [502, 502, 502]);
    assert.equal(asked.length, 2);
  });

  test('the connections end when the link does', async (t) => {
    const { way, sockets } = await server(t);
    const { link, open, answer } = await direct(t, way);
    assert.equal(await answer(open()), 200);
    await eventually('connected', 10_000, () => sockets.length === 1);
    let ended = false;
    sockets[0]!.on('close', () => (ended = true)).resume();
    link.destroy();
    await eventually('ended', 10_000, () => ended);
  });
});
