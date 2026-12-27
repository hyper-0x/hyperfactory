/**
 * Runs inside an agent's Linux sandbox: an HTTP proxy on the sandbox's own 127.0.0.1, then the tool,
 * `node relay.ts <program> [arguments]`. Each CONNECT goes as an HTTP/2 stream over descriptor 5 to the
 * service (internet.ts), which alone decides what may be reached. So the relay has nothing to protect: a
 * tool that kills it only loses its own network (and this stage), and one that takes the descriptor or
 * imitates the relay can ask the service for no more than the relay can. It imports only Node's own
 * modules, because it is the one file of ours that the sandbox shows.
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { constants } from 'node:os';

const LINK = 5;
const MAX_CONNECTIONS = 64;

/** Every variable that sends a tool to the relay. */
function proxyEnv(port: number): Record<string, string> {
  const env: Record<string, string> = { NODE_USE_ENV_PROXY: '1' };
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) env[name] = env[name.toLowerCase()] = `http://127.0.0.1:${port}`;
  env.NO_PROXY = env.no_proxy = '127.0.0.1,localhost';
  return env;
}

const [program = '', ...args] = process.argv.slice(2);
const link = new net.Socket({ fd: LINK, readable: true, writable: true });
const session = http2.connect('http://relay', { createConnection: () => link, maxSessionMemory: 32 });
session.setLocalWindowSize(MAX_CONNECTIONS * 65_535 * 2);
session.on('error', () => {});
link.on('error', () => {});

const server = http.createServer({ maxHeaderSize: 8192 }, (_request, response) => {
  response.writeHead(405, { connection: 'close' }).end('only CONNECT: plain http:// is not passed on\n');
});
server.maxConnections = MAX_CONNECTIONS;
server.on('connect', (request, client: net.Socket, head) => {
  client.on('error', () => {});
  const refuse = (status: number, why: string) => client.end(`HTTP/1.1 ${status} ${why}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  let out: http2.ClientHttp2Stream;
  try {
    out = session.request({ ':method': 'CONNECT', ':authority': request.url ?? '' });
  } catch {
    return refuse(502, 'no way out');
  }
  let answered = false;
  out.on('error', () => {});
  out.once('response', (headers) => {
    answered = true;
    const status = Number(headers[':status']);
    if (status !== 200) {
      let why = '';
      out.setEncoding('utf8').on('data', (text) => (why += text));
      out.on('end', () => refuse(status, why));
      return;
    }
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) out.write(head);
    client.pipe(out);
    out.pipe(client);
  });
  out.once('close', () => (answered ? client.end() : refuse(502, 'no way out')));
  client.once('close', () => out.close());
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address() as AddressInfo;
  // The link is not handed on: Node closes what it inherited in every program it starts.
  const tool = spawn(program, args, { stdio: 'inherit', env: { ...process.env, ...proxyEnv(port) } });
  tool.on('error', (error) => {
    console.error(String(error));
    process.exit(127);
  });
  tool.on('exit', (code, signal) => process.exit(code ?? 128 + constants.signals[signal!]));
});
