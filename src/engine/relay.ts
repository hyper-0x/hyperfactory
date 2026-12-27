/**
 * Runs inside an agent's Linux sandbox: an HTTP proxy on the sandbox's own 127.0.0.1, then the tool,
 * `node relay.ts <port> <program> [arguments]`. Each CONNECT goes as an HTTP/2 stream over descriptor 5 to the
 * service (internet.ts), which alone decides what may be reached. So the relay has nothing to protect: a
 * tool that kills it only loses its own network (and this stage). One that takes the descriptor (with
 * pidfd_getfd, which our filter leaves open, where Yama is off) or imitates the relay can ask the service
 * for no more than the relay can. It imports only Node's own
 * modules, because it is the one file of ours that the sandbox shows.
 */
import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { constants } from 'node:os';

const LINK = 5;
const MAX_CONNECTIONS = 64;
/** The sandbox has a network of its own, so this port is always free there. It is below those the system hands out. */
export const PROXY_PORT = 3128;

/** Every variable that sends a tool to the relay. Its own server on 127.0.0.1 is reached directly. */
export function proxyEnv(port = PROXY_PORT): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY']) env[name] = env[name.toLowerCase()] = `http://127.0.0.1:${port}`;
  env.NO_PROXY = env.no_proxy = '127.0.0.1,localhost';
  return env;
}

/** `port`: PROXY_PORT in a sandbox; 0, any free one, for a test outside. */
function relay(port: number, [program = '', ...args]: string[]): void {
  const link = new net.Socket({ fd: LINK, readable: true, writable: true });
  const session = http2.connect('http://relay', { createConnection: () => link, maxSessionMemory: 32 });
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

  server.once('error', () => {
    console.error(`the relay cannot listen on port ${port} of the sandbox: something else has it`);
    process.exit(126);
  });
  server.listen(port, '127.0.0.1', () => {
    // First in the output, so nothing the tool prints can pass for a sandbox that did not start.
    writeSync(1, 'the sandbox is up\n');
    // The link is not handed on: Node closes what it inherited in every program it starts.
    const tool = spawn(program, args, { stdio: 'inherit', env: { ...process.env, ...proxyEnv((server.address() as AddressInfo).port) } });
    tool.on('error', (error) => {
      console.error(String(error));
      process.exit(127);
    });
    tool.on('exit', (code, signal) => process.exit(code ?? 128 + constants.signals[signal!]));
  });
}

if (import.meta.main) relay(Number(process.argv[2]), process.argv.slice(3));
