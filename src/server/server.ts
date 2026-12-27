import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { ConnectionsError, type ConnectionsService } from '../connections/connections.ts';
import type { Actor, Engine, FactoryConfig, HumanAction, Run, Store, Usage } from '../contract.ts';
import { cut } from '../core/guards.ts';
import { PaperclipError, type PaperclipService } from '../paperclip/paperclip.ts';

const BODY_LIMIT = 64 * 1024;
/** Paperclip's calls carry the whole task's context. */
const CALL_LIMIT = 1024 * 1024;
const ACTOR: Actor = { kind: 'human', name: 'local-user' };
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createServer({ engine, store, config, connections, paperclip, webDir, token }: {
  engine: Engine;
  store: Store;
  config: FactoryConfig;
  connections: ConnectionsService;
  paperclip: PaperclipService;
  webDir: string;
  token: string;
}): http.Server {
  // Comparing digests takes the same time whatever was sent, its length included.
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const expected = digest(token);
  const right = (value: string | null | undefined) => value != null && timingSafeEqual(digest(value), expected);

  function signedIn(req: http.IncomingMessage): boolean {
    const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
    const cookies = (req.headers.cookie ?? '').split(';').map((part) => part.trim());
    return right(bearer) || cookies.some((c) => c.startsWith('factory_token=') && right(c.slice('factory_token='.length)));
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Host and Origin checks stop other websites (and DNS rebinding) from driving the factory.
    const host = req.headers.host ?? '';
    if (!LOCAL_HOST.test(host)) throw new HttpError(403, 'Host not allowed');
    const origin = req.headers.origin;
    if (origin !== undefined && origin.toLowerCase() !== `http://${host.toLowerCase()}`) {
      throw new HttpError(403, 'Origin not allowed');
    }

    // Prefixing (not using a base) keeps a path like "//x" from being read as a host.
    const url = URL.parse(`http://localhost${req.url ?? '/'}`);
    const path = url?.pathname;
    // For the temporary page: the address with the token leaves a cookie behind.
    if (req.method === 'GET' && path === '/' && right(url?.searchParams.get('token'))) {
      res.writeHead(303, {
        location: '/',
        'set-cookie': `factory_token=${token}; HttpOnly; SameSite=Strict; Path=/`,
        'cache-control': 'no-store',
      });
      return void res.end();
    }
    // The one route without the app's token: Paperclip has its own secret, which opens nothing else.
    if (path === '/paperclip/call') {
      if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
      paperclip.authorize(req.headers['x-factory-secret']);
      paperclip.call(await readJson(req, CALL_LIMIT));
      return send(res, 200, {});
    }
    if (!signedIn(req)) throw new HttpError(401, 'Not signed in');
    if (path === undefined) throw new HttpError(400, 'Bad URL');
    const run = /^\/api\/runs\/([^/]+)(\/diff|\/actions)?$/.exec(path);
    const id = run?.[1];
    const sub = run?.[2];

    if (req.method === 'POST') {
      const type = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
      if (type !== 'application/json') throw new HttpError(415, 'Content-Type must be application/json');
      if (path === '/api/connections/select') {
        return send(res, 200, await connections.select(await readJson(req)));
      }
      if (path === '/api/connections/keys') {
        const { provider, key } = strings(await readJson(req), ['provider', 'key']);
        return send(res, 200, await connections.saveKey(provider, key));
      }
      if (path === '/api/connections/keys/delete') {
        return send(res, 200, await connections.deleteKey(strings(await readJson(req), ['provider']).provider));
      }
      if (path === '/api/connections/install') {
        return send(res, 202, await connections.install(strings(await readJson(req), ['tool']).tool));
      }
      if (path === '/api/connections/sign-in') {
        return send(res, 202, await connections.signIn(strings(await readJson(req), ['tool']).tool));
      }
      if (path === '/api/paperclip/on' || path === '/api/paperclip/off') {
        strings(await readJson(req), []);
        return send(res, 202, path.endsWith('/on') ? paperclip.on() : paperclip.off());
      }
      if (path === '/api/paperclip/install') {
        strings(await readJson(req), []);
        return send(res, 202, await paperclip.install());
      }
      if (path === '/api/paperclip/install/cancel') {
        strings(await readJson(req), []);
        return send(res, 202, paperclip.cancelInstall());
      }
      if (path === '/api/paperclip/remove') {
        strings(await readJson(req), []);
        return send(res, 200, await paperclip.remove());
      }
      if (path === '/api/runs') {
        const input = newRun(await readJson(req));
        const unready = engine.unready();
        if (unready) throw new HttpError(409, unready);
        return send(res, 201, { run: engine.createRun(input) });
      }
      if (id !== undefined && sub === '/actions') {
        const action = humanAction(await readJson(req));
        requireRun(id);
        const result = await engine.act(id, action, ACTOR);
        return result.ok ? send(res, 200, { run: result.run }) : send(res, 409, { error: result.reason });
      }
      throw new HttpError(404, 'Not found');
    }
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed');

    if (path === '/api/state') return send(res, 200, { config, runs: store.listRuns().map(listed), waiting: engine.waiting() });
    if (path === '/api/events') return events(req, res);
    if (path === '/api/connections') return send(res, 200, await connections.list());
    if (path === '/api/paperclip') return send(res, 200, paperclip.status());
    if (id !== undefined && sub === undefined) {
      return send(res, 200, { run: requireRun(id), events: store.events(id) });
    }
    if (id !== undefined && sub === '/diff') {
      requireRun(id);
      return send(res, 200, { diff: await engine.diff(id) });
    }
    return file(res, path);
  }

  function requireRun(id: string) {
    const run = store.getRun(id);
    if (!run) throw new HttpError(404, 'Unknown run');
    return run;
  }

  function events(req: http.IncomingMessage, res: http.ServerResponse): void {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    res.write(': connected\n\n');
    const unsubscribe = engine.subscribe((runId) => res.write(`data: ${json({ runId })}\n\n`));
    const unwatch = connections.subscribe(() => res.write(`data: ${json({ connections: true })}\n\n`));
    const unfollow = paperclip.subscribe(() => res.write(`data: ${json({ paperclip: true })}\n\n`));
    res.on('close', () => {
      unsubscribe();
      unwatch();
      unfollow();
    });
  }

  async function file(res: http.ServerResponse, path: string): Promise<void> {
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      throw new HttpError(400, 'Bad URL');
    }
    if (decoded.includes('\0')) throw new HttpError(400, 'Bad URL');
    const root = await realpath(webDir).catch(() => resolve(webDir));
    // realpath also catches symlinks that point outside webDir.
    const target = await realpath(join(root, decoded)).catch(() => null);
    let name = target?.startsWith(root + sep) ? target : join(root, 'index.html');
    let body = await readFile(name).catch(() => null);
    if (body === null) {
      name = join(root, 'index.html');
      body = await readFile(name).catch(() => null);
    }
    if (body === null) throw new HttpError(404, 'Page not built. Run: npm run web:build');
    res.writeHead(200, {
      'content-type': TYPES[extname(name)] ?? 'application/octet-stream',
      'x-content-type-options': 'nosniff',
    });
    res.end(body);
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (error instanceof HttpError || error instanceof ConnectionsError || error instanceof PaperclipError) {
        return send(res, error.status, { error: error.message });
      }
      console.error(error);
      send(res, 500, { error: 'Internal error' });
    });
  });
}

/**
 * JSON as it leaves the service. Half of a surrogate pair (an agent's text, or a log cut in the
 * middle of a character) is no text and a reader may refuse the whole reply: it becomes U+FFFD.
 * What is saved, compared or given to git is not touched.
 */
const json = (body: unknown) => JSON.stringify(body, (key, value) => {
  if (key === 'usage' && value && !counts(value as Usage)) return null;
  return typeof value === 'string' ? value.toWellFormed() : value;
});

/** Numbers of tokens saved before they were checked can be ones the app cannot read: then there is no usage. */
const counts = ({ inputTokens, outputTokens, cachedInputTokens }: Usage) =>
  [inputTokens, outputTokens, cachedInputTokens].every((n) => Number.isSafeInteger(n) && n >= 0);

/** The list has every run there ever was, so it has only the start of each long text; the run's own reply has all. */
const listed = (run: Run): Run => ({
  ...run,
  description: cut(run.description, LISTED),
  feedback: run.feedback === null ? null : cut(run.feedback, LISTED),
  reason: run.reason === null ? null : cut(run.reason, LISTED),
});
const LISTED = 300;

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(json(body));
}

function readJson(req: http.IncomingMessage, limit = BODY_LIMIT): Promise<unknown> {
  return new Promise((done, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    // Past the limit the rest is still read and dropped, so the client gets the 413 and not a reset.
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
      else fail(new HttpError(413, 'Body too large'));
    });
    req.on('end', () => {
      try {
        done(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        fail(new HttpError(400, 'Bad JSON'));
      }
    });
    req.on('error', fail);
  });
}

/** An object with exactly these keys, all strings. */
function strings<K extends string>(value: unknown, keys: K[]): Record<K, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HttpError(400, 'Body must be a JSON object');
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== keys.length || !keys.every((k) => typeof record[k] === 'string')) {
    throw new HttpError(400, `Expected exactly these text fields: ${keys.join(', ')}`);
  }
  return record as Record<K, string>;
}

function newRun(body: unknown): { title: string; description: string } {
  const input = strings(body, ['title', 'description']);
  const title = input.title.trim();
  if (title.length < 1 || title.length > 200) throw new HttpError(400, 'Title must be 1 to 200 characters');
  if (input.description.length > 20000) throw new HttpError(400, 'Description must be at most 20000 characters');
  return { title, description: input.description };
}

function humanAction(body: unknown): HumanAction {
  const type = (body as { type?: unknown } | null)?.type;
  switch (type) {
    case 'approve':
      return { type, sha: strings(body, ['type', 'sha']).sha };
    case 'reject':
      return { type, comment: strings(body, ['type', 'comment']).comment };
    case 'retry':
    case 'cancel':
      strings(body, ['type']);
      return { type };
    default:
      throw new HttpError(400, 'Unknown action');
  }
}
