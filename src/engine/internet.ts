/**
 * The only way out of an agent's sandbox on Linux (SPEC.md, "Engine"). The sandbox has a network of its own;
 * relay.ts inside it sends each connection as an HTTP/2 CONNECT stream over one inherited socket, and this end,
 * outside, decides and makes the connection. Everything that is allowed or not is decided here.
 */
import { createSocket } from 'node:dgram';
import { lookup as resolveName } from 'node:dns/promises';
import http2 from 'node:http2';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import type { Duplex } from 'node:stream';

const PORTS = [80, 443];
export const MAX_CONNECTIONS = 64;
const HEADER_LIMIT = 8192;
const CONNECT_MS = 30_000;

type Family = 'ipv4' | 'ipv6';
const family = (address: string): Family => (net.isIPv4(address) ? 'ipv4' : 'ipv6');

function range(address: string, bits: number): net.BlockList {
  const list = new net.BlockList();
  list.addSubnet(address, bits, family(address));
  return list;
}

/** In this order: the first that matches names the refusal. */
const RULES: Record<Family, [why: string, list: net.BlockList][]> = {
  ipv4: [
    ['the unspecified address', range('0.0.0.0', 8)],
    ['loopback', range('127.0.0.0', 8)],
    ['link-local', range('169.254.0.0', 16)],
    ['multicast', range('224.0.0.0', 4)],
    ['broadcast or reserved', range('240.0.0.0', 4)],
  ],
  ipv6: [
    ['loopback', range('::1', 128)],
    ['the unspecified address', range('::', 128)],
    ['IPv4 written as IPv6', range('::', 96)],
    ['IPv4 written as IPv6', range('::ffff:0:0', 96)],
    ['IPv4 written as IPv6', range('64:ff9b:1::', 48)],
    // 6to4 and Teredo carry an IPv4 address inside; refused whole, not read. (ISATAP needs a tunnel on this computer.)
    ['IPv4 written as IPv6', range('2002::', 16)],
    ['IPv4 written as IPv6', range('2001::', 32)],
    ['link-local', range('fe80::', 10)],
    // Where one cloud answers with its secrets over IPv6.
    ['link-local', range('fd00:ec2::254', 128)],
    ['multicast', range('ff00::', 8)],
  ],
};
/** How a network without IPv4 writes an IPv4 address; its last 32 bits are that address. */
const TRANSLATED = range('64:ff9b::', 96);

function embedded(address: string): string {
  const groups = new URL(`http://[${address}]`).hostname.slice('[64:ff9b::'.length, -1).split(':');
  const [low = 0, high = 0] = groups.reverse().map((group) => parseInt(group || '0', 16));
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

/** Why none of these may be connected to, or null. `own`: every address of this computer. */
export function refusal(addresses: string[], own: string[]): string | null {
  const mine = new net.BlockList();
  for (const address of own.map((one) => one.split('%')[0]!)) if (net.isIP(address)) mine.addAddress(address, family(address));
  const judge = (address: string): string | null => {
    if (!net.isIP(address) || address.includes('%')) return 'not a plain address';
    const kind = family(address);
    if (kind === 'ipv6' && TRANSLATED.check(address, kind)) {
      const why = judge(embedded(address));
      return why && `${why}, written as IPv6`;
    }
    const rule = RULES[kind].find(([, list]) => list.check(address, kind));
    return rule?.[0] ?? (mine.check(address, kind) ? 'an address of this computer' : null);
  };
  if (addresses.length === 0) return 'the name has no address';
  for (const address of addresses) {
    const why = judge(address);
    if (why) return why;
  }
  return null;
}

/** Whether the system lets us listen there, which it does only for its own addresses. */
function bindable(address: string): Promise<boolean> {
  const socket = createSocket(net.isIPv4(address) ? 'udp4' : 'udp6');
  return new Promise<boolean>((done) => {
    socket.once('error', () => done(false));
    socket.bind(0, address, () => done(true));
  }).finally(() => socket.close());
}

/**
 * Every address of this computer, read anew. The list of interfaces leaves out those without a link (a
 * bridge with nothing on it), so the system is asked about each address too.
 */
export async function ownAddresses(addresses: string[]): Promise<string[]> {
  const listed = Object.values(networkInterfaces()).flatMap((all) => all ?? []).map((one) => one.address);
  const found = await Promise.all(addresses.filter((a) => net.isIP(a)).map(async (address) => {
    // Where the system lets us listen anywhere (ip_nonlocal_bind), this says nothing.
    const nowhere = net.isIPv4(address) ? '192.0.2.1' : '2001:db8::1';
    return (await bindable(address)) && !(await bindable(nowhere)) ? [address] : [];
  }));
  return [...listed, ...found.flat()];
}

/** `host:port` as a CONNECT names it, or why not. */
export function target(authority: string): { host: string; port: number } | string {
  const match = /^(?:\[([0-9a-fA-F:.]+)\]|([A-Za-z0-9._-]{1,253})):(\d{1,5})$/.exec(authority);
  if (!match || (match[1] !== undefined && !net.isIPv6(match[1]))) return 'not a host and port';
  const port = Number(match[3]);
  if (!PORTS.includes(port)) return `only ports ${PORTS.join(' and ')}`;
  return { host: match[1] ?? match[2]!, port };
}

/** For tests: what stands in for the system. */
export interface Way {
  lookup?: (host: string) => Promise<string[]>;
  connect?: (address: string, port: number) => net.Socket;
  connectMs?: number;
}

const lookupAll = async (host: string) => (await resolveName(host, { all: true, verbatim: true })).map((found) => found.address);
const plainConnect = (address: string, port: number) => net.connect({ host: address, port, allowHalfOpen: true });

class Refused extends Error {}

/** Rejects when the signal does. */
function aborted(signal: AbortSignal): Promise<never> {
  const promise = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  promise.catch(() => {});
  return promise;
}

// A lookup cannot be stopped, and it runs in one of the threads that every other name the service looks up
// needs too. So the service, for all its sandboxes together, has at most this many under way; the others wait,
// and one that is no longer wanted by its turn is never begun.
const LOOKUPS = 2;
let looking = 0;
const waiting: (() => void)[] = [];

async function inTurn(host: string, lookup: Required<Way>['lookup'], unwanted: AbortSignal): Promise<string[]> {
  unwanted.throwIfAborted();
  if (looking < LOOKUPS) looking++;
  else {
    await new Promise<void>((begin, give) => {
      const turn = () => {
        unwanted.removeEventListener('abort', leave);
        begin();
      };
      const leave = () => {
        waiting.splice(waiting.indexOf(turn), 1);
        give(unwanted.reason);
      };
      unwanted.addEventListener('abort', leave, { once: true });
      waiting.push(turn);
    });
  }
  const answer = lookup(host);
  // The place goes to the next one only when this one has answered.
  const free = () => {
    const next = waiting.shift();
    if (next) next();
    else looking--;
  };
  answer.then(free, free);
  return answer;
}

/** A connection to what `authority` names: looked up once, every answer checked, then exactly those addresses. */
async function reach(authority: string, signal: { late: AbortSignal; gone: AbortSignal }, way: Required<Way>): Promise<net.Socket> {
  const to = target(authority);
  if (typeof to === 'string') throw new Refused(to);
  const either = AbortSignal.any([signal.late, signal.gone]);
  const addresses = await Promise.race([inTurn(to.host, way.lookup, either), aborted(signal.late)]);
  const why = refusal(addresses, await ownAddresses(addresses));
  if (why) throw new Refused(why);
  const stopped = aborted(either);
  let last: unknown;
  for (const address of addresses) {
    either.throwIfAborted();
    const socket = way.connect(address, to.port);
    try {
      await Promise.race([
        new Promise<void>((done, fail) => {
          socket.once('connect', done).once('error', fail);
        }),
        stopped,
      ]);
      return socket;
    } catch (error) {
      socket.on('error', () => {}).destroy();
      last = error;
    }
  }
  throw last;
}

/** Serves one sandbox over `link` until that closes; then every connection made for it ends too. */
export function serveInternet(link: Duplex, way: Way = {}): void {
  const full = { lookup: lookupAll, connect: plainConnect, connectMs: CONNECT_MS, ...way };
  // Lookups and connections under way or open. A lookup that has begun cannot be stopped, so it counts until it
  // has answered, also when its stream is gone.
  let open = 0;
  const session = http2.performServerHandshake(link, {
    maxSessionMemory: 32,
    settings: { maxConcurrentStreams: MAX_CONNECTIONS, maxHeaderListSize: HEADER_LIMIT },
  });
  // Whatever goes wrong with the other end is its own affair. When the link closes, so do the session and its
  // streams, and each stream takes its connection with it.
  session.on('error', () => {});
  link.on('error', () => {});

  session.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    const no = (status: number, why: string) => {
      if (stream.destroyed || stream.closed) return;
      stream.respond({ ':status': status });
      stream.end(why);
    };
    if (headers[':method'] !== 'CONNECT') return no(405, 'only CONNECT');
    if (open >= MAX_CONNECTIONS) return no(503, 'too many connections at once');
    open++;
    const gone = new AbortController();
    stream.once('close', () => gone.abort());
    const signal = { late: AbortSignal.timeout(full.connectMs), gone: gone.signal };
    reach(String(headers[':authority'] ?? ''), signal, full).then(
      (socket) => {
        socket.once('close', () => {
          open--;
          if (!stream.writableEnded) stream.close(http2.constants.NGHTTP2_CONNECT_ERROR);
        });
        socket.on('error', () => {});
        if (stream.destroyed || stream.closed) return socket.destroy();
        stream.once('close', () => socket.destroy());
        stream.respond({ ':status': 200 });
        stream.pipe(socket);
        socket.pipe(stream);
      },
      (error) => {
        open--;
        if (error instanceof Refused) no(403, `refused by Hyperfactory: ${error.message}`);
        else no(502, 'the connection could not be made');
      },
    );
  });
}
