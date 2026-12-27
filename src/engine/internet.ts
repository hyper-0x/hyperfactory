/**
 * The only way out of an agent's sandbox on Linux (SPEC.md, "Engine"). The sandbox has a network of its own;
 * relay.ts inside it sends each connection as an HTTP/2 CONNECT stream over one inherited socket, and this end,
 * outside, decides and makes the connection. Everything that is allowed or not is decided here.
 */
import { createSocket } from 'node:dgram';
import { readFileSync } from 'node:fs';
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

/** The address the system would send from to reach this one; nothing is sent. Null where it has no way there. */
function source(address: string): Promise<string | null> {
  const socket = createSocket(net.isIPv4(address) ? 'udp4' : 'udp6');
  return new Promise<string | null>((done) => {
    socket.once('error', () => done(null));
    // Its callback is told of a failure too.
    socket.connect(9, address, (error?: Error) => done(error ? null : socket.address().address));
  }).finally(() => socket.close());
}

/**
 * The IPv6 ranges that Linux takes as its own by a `local` route. Such an address need not be on any interface,
 * and then it is neither the source of anything nor one we may listen on.
 */
function localRoutes(): net.BlockList {
  const list = new net.BlockList();
  let table = '';
  try {
    table = readFileSync('/proc/net/ipv6_route', 'utf8');
  } catch {
    // Not Linux.
  }
  for (const line of table.split('\n')) {
    // destination, prefix length, ..., flags, device
    const [to = '', bits = '', , , , , , , flags = ''] = line.trim().split(/\s+/);
    const RTF_LOCAL = 0x80000000;
    if (parseInt(flags, 16) >= RTF_LOCAL) list.addSubnet(to.match(/.{4}/g)!.join(':'), parseInt(bits, 16), 'ipv6');
  }
  return list;
}

async function ours(address: string): Promise<boolean> {
  if (net.isIPv6(address) && localRoutes().check(address, 'ipv6')) return true;
  // An address of this computer is reached from itself, whatever ip_nonlocal_bind says.
  const from = await source(address);
  if (from !== null && net.isIP(from)) {
    const same = new net.BlockList();
    same.addAddress(from.split('%')[0]!, family(from));
    if (same.check(address, family(address))) return true;
  }
  // A route can name another source (`ip route add local ... src ...`); then only listening tells. Where the
  // system lets us listen anywhere (ip_nonlocal_bind), this says nothing.
  const nowhere = net.isIPv4(address) ? '192.0.2.1' : '2001:db8::1';
  return (await bindable(address)) && !(await bindable(nowhere));
}

/**
 * Every address of this computer, read anew. The list of interfaces leaves out those without a link (a
 * bridge with nothing on it), so the system is asked about each address too.
 */
export async function ownAddresses(addresses: string[]): Promise<string[]> {
  const listed = Object.values(networkInterfaces()).flatMap((all) => all ?? []).map((one) => one.address);
  const found = await Promise.all(addresses.filter((a) => net.isIP(a)).map(async (address) => ((await ours(address)) ? [address] : [])));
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
  /** Host names that are not connected to, in any case and with or without the dot at the end. */
  refused?: string[];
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

/** A connection to what `authority` names: looked up once, every answer checked, then exactly those addresses. */
async function reach(authority: string, signal: { late: AbortSignal; gone: AbortSignal }, way: Required<Way>): Promise<net.Socket> {
  const to = target(authority);
  if (typeof to === 'string') throw new Refused(to);
  if (way.refused.includes(to.host.toLowerCase().replace(/\.$/, ''))) throw new Refused('closed to this agent');
  const either = AbortSignal.any([signal.late, signal.gone]);
  // getaddrinfo cannot be stopped. libuv gives such slow work half of Node's threads, so hung lookups leave file
  // work alone but make every other name the service looks up wait (SPEC.md, limits). No limit of ours.
  const addresses = await Promise.race([way.lookup(to.host), aborted(signal.late)]);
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
  const full = { lookup: lookupAll, connect: plainConnect, connectMs: CONNECT_MS, ...way, refused: way.refused ?? [] };
  // Lookups and connections under way or open. A lookup cannot be stopped, so it counts until it has answered or
  // the time to connect is over, also when its stream is gone; else streams opened and closed at once would pile
  // them up.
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
