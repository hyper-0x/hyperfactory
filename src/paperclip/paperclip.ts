// Paperclip as a second program on this computer (SPEC.md, "Paperclip").
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { delimiter, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Engine, PaperclipStatus, Store } from '../contract.ts';
import { redact } from '../connections/redact.ts';
import { lockSoon, toolsFolder } from '../connections/shared-tools.ts';
import { LOG_LIMIT, run } from '../engine/process.ts';
import { onWsl } from '../engine/sandbox-linux.ts';
import { api, ID, id, ok, type Api } from './api.ts';
import { setDatabasePort } from './config.ts';
import { createInstaller, SYSTEM_PATH, type InstallerOptions } from './install.ts';
import { openState } from './state.ts';
import { createTasks, type Link } from './tasks.ts';

const START_MS = 120_000;
/** Ports the system does not hand out by itself: those start at 32768 on Linux, 49152 on macOS. */
const PORTS = [20_000, 26_000] as const;
/** Held this far above a port while Paperclip has yet to listen on it: it tells another start that the port is spoken for. */
const CLAIM = 6_000;
/** What Paperclip writes once it listens: its own words, so check them again at each upgrade. */
const LISTENING = /Server listener bound on 127\.0\.0\.1:(\d{1,5});/;
/** How much of its output is shown when it stops by itself. */
const LAST_LINES = 20;
const UNREADABLE = 'The file paperclip.json in the data folder cannot be read.';
const UNREADABLE_SETTINGS = "Paperclip's own settings file cannot be read.";

/** A refusal the server can answer with: its status and a message that is safe to show. */
export class PaperclipError extends Error {
  status: 400 | 401 | 409 | 503;
  constructor(status: 400 | 401 | 409 | 503, message: string) {
    super(message);
    this.status = status;
  }
}

export interface PaperclipService {
  status(): PaperclipStatus;
  on(): PaperclipStatus;
  off(): PaperclipStatus;
  /** Starts installing the Paperclip we checked. */
  install(): Promise<PaperclipStatus>;
  cancelInstall(): PaperclipStatus;
  /** Deletes the program, never its data. */
  remove(): Promise<PaperclipStatus>;
  /** Called when the status changes. Returns unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** Our own address, once we listen; starts Paperclip if the user left it on. */
  boot(address: string): void;
  /** Stops the program and keeps the user's choice. */
  stop(): Promise<void>;
  /** Refuses a call that may not be read. */
  authorize(secret: unknown): void;
  /** A call that was authorized. It is answered at once; the work comes later. */
  call(body: unknown): void;
}

const NOT_ON_WINDOWS = 'Paperclip does not work on Windows yet.';

export function createPaperclip(options: {
  dataDir: string;
  /** FACTORY_TOOLS: where installed programs go, shared between projects. Without it `<dataDir>/tools`. */
  tools?: string;
  engine: Engine;
  store: Store;
  startMs?: number;
  handoverMs?: number;
  wsl?: boolean;
  /** For tests. */
  installer?: Omit<InstallerOptions, 'dataDir' | 'tools' | 'changed'>;
}): PaperclipService {
  const dataDir = resolve(options.dataDir);
  const tools = toolsFolder(dataDir, options.tools);
  // Paperclip runs agents and keeps their keys, which the Windows user's programs could read in WSL.
  const wsl = options.wsl ?? onWsl();
  const installed = join(tools, 'paperclip', 'node_modules');
  const program = join(installed, '.bin', 'paperclipai');
  const folder = join(dataDir, 'paperclip');
  const state = openState(dataDir);
  const { saved, save } = state;
  const tasks = createTasks({ engine: options.engine, store: options.store, saved, save, handoverMs: options.handoverMs });
  const listeners = new Set<() => void>();
  let phase: 'off' | 'starting' | 'on' | 'stopping' | 'failed' = 'off';
  let detail: string | null = null;
  const installer = createInstaller({
    ...options.installer,
    dataDir,
    tools,
    changed: () => { for (const listener of listeners) listener(); },
  });
  let address = '';
  /** The current start: its end, its secret, and once on, its link and address. */
  let session: { abort: AbortController; secret: string; link?: Link; url?: string } | undefined;
  /** Settles when the program of the last start is gone. */
  let gone: Promise<unknown> = Promise.resolve();

  function set(next: typeof phase, why: string | null = null): void {
    phase = next;
    detail = why;
    for (const listener of listeners) listener();
  }

  function version(): string | null {
    try {
      return JSON.parse(readFileSync(join(installed, 'paperclipai', 'package.json'), 'utf8')).version ?? null;
    } catch {
      return null;
    }
  }

  function status(): PaperclipStatus {
    const missing = (phase === 'off' || phase === 'failed') && !existsSync(program);
    const have = version();
    // Said, never done by itself: removing and installing are the user's to ask for.
    const older = have !== null && have !== installer.version && existsSync(program)
      ? `Hyperfactory now comes with Paperclip ${installer.version}. Remove and install it to update.`
      : null;
    return {
      state: missing ? 'missing' : phase,
      url: phase === 'on' ? session!.url! : null,
      version: have,
      detail: missing ? 'Paperclip is not installed.' : detail ?? older,
      // Null: there is nothing to offer.
      install: wsl ? null : installer.info(),
    };
  }

  /** The company and the agent, made only when Paperclip does not have them. */
  async function prepare(call: Api, secret: string, signal: AbortSignal): Promise<string> {
    const company = saved.companyId ? await call('GET', `/companies/${saved.companyId}`) : null;
    if (!company || company.status === 404) {
      saved.companyId = id(ok(await call('POST', '/companies', { name: 'Hyperfactory' }), 'making the company')?.id, 'the company');
      save();
    } else ok(company, 'reading the company');
    const adapterConfig = {
      url: `${address}/paperclip/call`,
      method: 'POST',
      timeoutMs: 0,
      headers: { 'x-factory-secret': secret },
    };
    const agents = ok(await call('GET', `/companies/${saved.companyId}/agents`), 'listing agents') as { id: string }[];
    if (agents.some((agent) => agent.id === saved.agentId)) {
      ok(await call('PATCH', `/agents/${saved.agentId}`, { adapterConfig }), 'updating the agent');
    } else {
      const agent = { name: 'Factory', role: 'engineer', adapterType: 'http', adapterConfig };
      saved.agentId = id(ok(await call('POST', `/companies/${saved.companyId}/agents`, agent), 'making the agent')?.id, 'the agent');
      save();
    }
    // A new agent is not called until Paperclip has finished preparing it.
    while (ok(await call('GET', `/agents/${saved.agentId}`), 'reading the agent').lifecycleState === 'preparing') {
      await sleep(200, undefined, { signal });
    }
    return saved.agentId!;
  }

  async function start(): Promise<void> {
    if (state.unreadable) return set('failed', UNREADABLE);
    const abort = new AbortController();
    const current: NonNullable<typeof session> = { abort, secret: randomBytes(32).toString('hex') };
    session = current;
    set('starting');
    const claims: Server[] = [];
    const fail = (why: string) => {
      if (abort.signal.aborted) return; // switched off, stopping, or failed already
      abort.abort();
      set('failed', why);
    };
    let late = false; // out of time: what it wrote is shown, as when it stops by itself
    const timer = setTimeout(() => {
      late = !abort.signal.aborted;
      fail('Paperclip did not get ready in time.');
    }, options.startMs ?? START_MS);
    /** Held while the program runs from the shared folder, so that no service removes it. */
    let release: (() => void) | null = null;
    try {
      await gone;
      abort.signal.throwIfAborted();
      release = await lockSoon(join(tools, 'paperclip.lock'), 'shared', 5000, abort.signal);
      abort.signal.throwIfAborted();
      if (!release || !existsSync(program)) return fail(release ? 'Paperclip is not installed.' : 'Paperclip is being removed or replaced.');
      // A first start that was cut off can leave a database that never starts again. It is kept, not deleted.
      if (!saved.companyId && existsSync(folder)) {
        renameSync(folder, `${folder}-unfinished-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      }
      mkdirSync(join(folder, 'home'), { recursive: true });
      const port = await freePort(claims);
      const databasePort = await freePort(claims);
      abort.signal.throwIfAborted();
      if (!setDatabasePort(folder, databasePort)) return fail(UNREADABLE_SETTINGS);
      // Its whole environment: it never sees the user's sign-ins or keys.
      const env = {
        PATH: [dirname(process.execPath), ...SYSTEM_PATH].join(delimiter),
        LANG: process.env.LANG ?? 'en_US.UTF-8',
        HOME: join(folder, 'home'),
        PAPERCLIP_HOME: folder,
        DO_NOT_TRACK: '1',
        PAPERCLIP_TELEMETRY_DISABLED: '1',
        PAPERCLIP_NO_BROWSER: 'true',
        PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST: address,
        PORT: String(port),
      };
      const command = [program, 'onboard', '--yes', '--no-install-service', '--bind', 'loopback', '--data-dir', folder];
      // Where it says it listens: not the port asked for, when something took that one first.
      let listening: string | undefined;
      let said = '';
      const onStdout = (text: string) => {
        if (listening) return;
        said += text;
        listening = LISTENING.exec(said)?.[1];
        said = said.slice(-200); // the line may come in two pieces
      };
      // Its own process group, with its database in it; the watchdog kills the group if we are killed.
      const letGo = release;
      release = null; // from here on it goes when the program has
      gone = run(command, { cwd: folder, replaceEnv: env, signal: abort.signal, onStdout }).then(({ log }) => {
        if (abort.signal.aborted && !late) return;
        const lines = redact(log, current.secret).trimEnd().split('\n');
        if (log.length >= LOG_LIMIT) lines.shift(); // cut in the middle, so perhaps in the middle of the secret
        console.error(`factory paperclip: it ${late ? 'did not get ready in time' : 'stopped by itself'}; its last output:\n${lines.slice(-LAST_LINES).join('\n')}`);
        fail('Paperclip stopped by itself.');
      }).finally(letGo);

      // Nothing is asked and no secret sent before it says so: until then, another program may answer there.
      while (!listening) await sleep(100, undefined, { signal: abort.signal });
      const url = `http://127.0.0.1:${listening}`;
      const call = api(url, abort.signal);
      while ((await call('GET', '/health').catch(() => null))?.status !== 200) {
        await sleep(200, undefined, { signal: abort.signal });
      }
      const agentId = await prepare(call, current.secret, abort.signal);
      abort.signal.throwIfAborted();
      current.url = url;
      current.link = { api: call, companyId: saved.companyId!, agentId, signal: abort.signal };
      set('on');
      tasks.arrive(current.link); // before anything is told
      tasks.sync(current.link);
    } catch (error) {
      if (abort.signal.aborted) return;
      console.error('factory paperclip:', error instanceof Error ? error.message : error);
      fail('Paperclip could not be set up.');
    } finally {
      release?.();
      clearTimeout(timer);
      for (const claim of claims) claim.close(); // by now Paperclip listens on the ports, or never will
    }
  }

  async function end(): Promise<void> {
    session?.abort.abort();
    await Promise.all([gone, tasks.idle()]);
  }

  options.engine.subscribe(() => {
    if (phase === 'on') tasks.sync(session!.link!);
  });

  return {
    status,

    on() {
      if (wsl) throw new PaperclipError(409, NOT_ON_WINDOWS);
      const { state: now } = status();
      if (now !== 'off' && now !== 'failed') throw new PaperclipError(409, `Paperclip is ${now === 'missing' ? 'not installed' : now}`);
      saved.enabled = true;
      save();
      void start();
      return status();
    },

    off() {
      const { state: now } = status();
      if (now === 'off' || now === 'missing') throw new PaperclipError(409, `Paperclip is ${now === 'off' ? 'off' : 'not installed'}`);
      saved.enabled = false;
      if (now !== 'stopping') {
        set('stopping');
        void end().then(() => set('off'));
      }
      save(); // after the stop has begun: a file that cannot be written must not keep it running
      return status();
    },

    async install() {
      if (wsl) throw new PaperclipError(409, NOT_ON_WINDOWS);
      const refused = await installer.start();
      if (refused) throw new PaperclipError(409, refused);
      return status();
    },

    cancelInstall() {
      if (!installer.cancel()) throw new PaperclipError(409, 'Paperclip is not being installed');
      return status();
    },

    async remove() {
      const running = () => phase === 'starting' || phase === 'on' || phase === 'stopping';
      const refuse = () => { if (running()) throw new PaperclipError(409, 'Switch Paperclip off first'); };
      refuse();
      await gone; // after a failed start its program may still be ending
      refuse();
      const refused = await installer.remove();
      if (refused) throw new PaperclipError(409, refused);
      if (phase === 'failed') set('off');
      return status();
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    boot(own) {
      address = own;
      if (!wsl && (saved.enabled || state.unreadable) && existsSync(program)) void start();
    },

    async stop() {
      await Promise.all([end(), installer.stop()]);
    },

    authorize(secret) {
      if (phase !== 'on') throw new PaperclipError(503, 'Paperclip is not on');
      // Comparing digests takes the same time whatever was sent.
      const digest = (value: string) => createHash('sha256').update(value).digest();
      if (typeof secret !== 'string' || !timingSafeEqual(digest(secret), digest(session!.secret))) {
        throw new PaperclipError(401, 'Not signed in');
      }
    },

    call(body) {
      if (phase !== 'on') throw new PaperclipError(503, 'Paperclip is not on');
      const { agentId, runId, context } = (body ?? {}) as { agentId?: unknown; runId?: unknown; context?: { issueId?: unknown } };
      const taskId = context?.issueId;
      const link = session!.link!;
      if (agentId !== link.agentId) throw new PaperclipError(400, 'Not our agent');
      // Both become part of an address.
      if (typeof runId !== 'string' || !ID.test(runId) || typeof taskId !== 'string' || !ID.test(taskId)) {
        throw new PaperclipError(400, 'No run or task id');
      }
      tasks.called(link, runId, taskId);
    },
  };
}

/**
 * A free port that stays ours until Paperclip listens on it, a moment later: the system gives it to
 * no program or connection by itself, and no other start takes it while `claims` are open. Paperclip
 * does not fail on a taken port, it moves to another one, and we would ask at the old one.
 */
export async function freePort(claims: Server[], range: readonly [number, number] = PORTS): Promise<number> {
  const listen = (port: number, host?: string) => new Promise<Server | null>((done) => {
    const server = createServer();
    server.once('error', () => done(null));
    server.listen(port, host, () => done(server));
  });
  const close = (server: Server) => new Promise((done) => server.close(done));
  for (let tries = 0; tries < 100; tries++) {
    const port = randomInt(...range);
    const claim = await listen(port + CLAIM, '127.0.0.1');
    if (!claim) continue;
    // A program on any of these has the port; on macOS each can be held while the others are free.
    let free = false;
    // IPv4 only: our address is, and a machine may have no IPv6 at all.
    for (const host of ['0.0.0.0', '127.0.0.1']) {
      const server = await listen(port, host);
      free = server !== null;
      if (!server) break;
      await close(server);
    }
    if (free) {
      claims.push(claim);
      return port;
    }
    await close(claim);
  }
  throw new Error('found no free port for Paperclip');
}
