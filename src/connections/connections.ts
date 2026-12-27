import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { Connections, ProviderId, ToolId, ToolStatus, Worker } from '../contract.ts';
import { onWsl } from '../engine/sandbox-linux.ts';
import { findProgram, findTool, installFolder, signInStatus, version } from './detect.ts';
import { toolsFolder } from './shared-tools.ts';
import type { Places } from './detect.ts';
import { install as runInstall } from './install.ts';
import { openKeychain } from './keychain.ts';
import { KeyStoreError, openSecretStore } from './secret-store.ts';
import { parseSelection, readSelection, writeSelection } from './selection.ts';
import { NoTerminal, signIn as openSignIn, signInOnLinux } from './signin.ts';
import type { Sign, ToolAdapter } from './tools/adapter.ts';
import { claude } from './tools/claude.ts';
import { codex } from './tools/codex.ts';
import { opencode } from './tools/opencode.ts';
import { pi } from './tools/pi.ts';
import { connectedWorker, WINDOWS_REFUSAL } from './worker.ts';

const TOOLS: ToolAdapter[] = [claude, codex, opencode, pi];
const PROVIDERS: { id: ProviderId; name: string }[] = [
  { id: 'anthropic', name: 'Anthropic' },
  { id: 'openai', name: 'OpenAI' },
  { id: 'openrouter', name: 'OpenRouter' },
];
const linux = process.platform === 'linux';
const KEY = /^[\x21-\x7e]{8,512}$/;

/** A refusal the server can answer with: its status and a message that is safe to show. */
export class ConnectionsError extends Error {
  status: 400 | 409;
  constructor(status: 400 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

export interface ConnectionsOptions {
  dataDir: string;
  /** FACTORY_TOOLS: where installed programs go, shared between projects. Without it `<dataDir>/tools`. */
  tools?: string;
  home?: string;
  path?: string;
  /** A keychain file instead of the login Keychain. */
  keychain?: string;
  programs?: { security?: string; secretTool?: string; open?: string; npm?: string };
  /** For tests. */
  wsl?: boolean;
}

export interface ConnectionsService {
  list(): Promise<Connections>;
  select(selection: unknown): Promise<Connections>;
  saveKey(provider: unknown, key: unknown): Promise<Connections>;
  deleteKey(provider: unknown): Promise<Connections>;
  /** Returns at once; subscribers hear when it ends. */
  install(tool: unknown): Promise<Connections>;
  signIn(tool: unknown): Promise<Connections>;
  /** Called when an install ends or the selection changes. Returns unsubscribe. */
  subscribe(listener: () => void): () => void;
  worker(): Worker;
}

export function createConnections(options: ConnectionsOptions): ConnectionsService {
  const places: Places = {
    dataDir: resolve(options.dataDir),
    tools: toolsFolder(resolve(options.dataDir), options.tools),
    home: options.home ?? homedir(),
    path: options.path ?? process.env.PATH ?? '',
  };
  mkdirSync(places.dataDir, { recursive: true });
  // There before an agent runs, so that the sandbox can close it wherever it is. A folder that cannot be
  // used must not stop the service: an install then says why.
  try {
    mkdirSync(places.tools!, { recursive: true });
  } catch (error) {
    console.error(`factory: programs cannot be installed: ${error instanceof Error ? error.message : error}`);
  }
  const wsl = options.wsl ?? onWsl();
  // Agents and keys need a sandbox and a key store that only these two have here. In WSL neither would keep
  // anything from the programs of the Windows user, so no key or sign-in is put there.
  const refusal = wsl ? WINDOWS_REFUSAL : linux || process.platform === 'darwin' ? null : 'Works on macOS and Linux only.';
  const programs = options.programs ?? {};
  const keychain = linux
    ? openSecretStore({ secretTool: programs.secretTool ?? '/usr/bin/secret-tool', cwd: places.dataDir })
    : openKeychain({ security: programs.security ?? '/usr/bin/security', file: options.keychain, cwd: places.dataDir });
  const installs = new Map<ToolId, { running: boolean; error: string | null }>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };

  function adapter(id: unknown): ToolAdapter {
    const tool = TOOLS.find((t) => t.id === id);
    if (!tool) throw new ConnectionsError(400, 'unknown tool');
    return tool;
  }

  function providerId(value: unknown): ProviderId {
    const provider = PROVIDERS.find((p) => p.id === value);
    if (!provider) throw new ConnectionsError(400, 'unknown provider');
    return provider.id;
  }

  function supported(): void {
    if (refusal) throw new ConnectionsError(409, refusal);
  }

  /** A key store's own reason reaches the person. */
  const told = (error: unknown): never => {
    throw error instanceof KeyStoreError ? new ConnectionsError(409, error.message) : error;
  };

  async function hasKey(id: ProviderId): Promise<{ hasKey: boolean; problem?: string }> {
    if (refusal) return { hasKey: false };
    try {
      return { hasKey: await keychain.has(id) };
    } catch (error) {
      if (!(error instanceof KeyStoreError)) throw error;
      return { hasKey: error.saved, problem: error.message };
    }
  }

  /** Whether there is something for us to install: no program, or none that its own sign-in is used with. */
  async function wanting(tool: ToolAdapter, path: string | null, found: string | null): Promise<boolean> {
    if (!path) return true;
    return tool.tested ? !tool.tested(found ?? (await version(tool, path, places))) : false;
  }

  async function status(tool: ToolAdapter): Promise<ToolStatus> {
    if (refusal) {
      return { id: tool.id, name: tool.name, path: null, version: null, signIn: 'unsupported', billing: 'unknown', detail: refusal, install: null, providers: [] };
    }
    // What is shown is what its own sign-in uses.
    const path = findTool(tool, places, true);
    const state = installs.get(tool.id);
    const [found, sign] = path
      ? await Promise.all([version(tool, path, places), signInStatus(tool, path, places)])
      : [null, { signIn: tool.status ? 'unknown' : 'not-needed', billing: 'unknown' } satisfies Sign];
    const missing = tool.install ? 'Not installed.' : `Not installed. Get ${tool.name} from its maker.`;
    const offered = Boolean(tool.install) && (await wanting(tool, path, found));
    const other = path && offered ? (found === null ? `${tool.name} did not say its version.` : `Hyperfactory uses ${tool.name} ${tool.install!.version} for your sign-in. Install it here; your own ${tool.name} stays as it is.`) : null;
    return {
      id: tool.id,
      name: tool.name,
      path,
      version: found,
      signIn: sign.signIn,
      billing: sign.billing,
      detail: [path ? null : missing, other, sign.reason, sign.signIn === 'out' ? tool.signedOutHint : null, tool.note].filter(Boolean).join(' ') || null,
      install: tool.install
        ? {
            package: tool.install.package,
            version: tool.install.version,
            folder: installFolder(places, tool),
            offered,
            running: state?.running ?? false,
            error: state?.error ?? null,
          }
        : null,
      providers: tool.providers,
    };
  }

  async function list(): Promise<Connections> {
    const demo: ToolStatus = {
      id: 'demo', name: 'Demo (no AI)', path: null, version: null, signIn: 'not-needed',
      billing: 'none', detail: null, install: null, providers: [],
    };
    const [tools, providers] = await Promise.all([
      Promise.all(TOOLS.map(status)),
      Promise.all(PROVIDERS.map(async (p) => ({ ...p, ...(await hasKey(p.id)) }))),
    ]);
    return { tools: [demo, ...tools], providers, selected: readSelection(places.dataDir) };
  }

  return {
    list,
    async select(value) {
      const selection = parseSelection(value);
      if (typeof selection === 'string') throw new ConnectionsError(400, selection);
      if (selection.tool !== 'demo') supported();
      writeSelection(places.dataDir, selection);
      notify();
      return list();
    },
    async saveKey(provider, key) {
      const id = providerId(provider);
      if (typeof key !== 'string' || !KEY.test(key)) {
        throw new ConnectionsError(400, 'a key is 8 to 512 printable characters without spaces');
      }
      supported();
      await keychain.save(id, key).catch(told);
      return list();
    },
    async deleteKey(provider) {
      const id = providerId(provider);
      supported();
      await keychain.remove(id).catch(told);
      return list();
    },
    async install(id) {
      const tool = adapter(id);
      supported();
      if (!tool.install) throw new ConnectionsError(400, `${tool.name} is not installed by us`);
      if (installs.get(tool.id)?.running) throw new ConnectionsError(409, 'already being installed');
      const path = findTool(tool, places, true);
      if (path && !(await wanting(tool, path, null))) throw new ConnectionsError(409, 'already installed');
      // Again, as the version was asked in between.
      if (installs.get(tool.id)?.running) throw new ConnectionsError(409, 'already being installed');
      const npm = programs.npm ?? findProgram('npm', places);
      if (!npm) throw new ConnectionsError(409, 'npm was not found');
      installs.set(tool.id, { running: true, error: null });
      void runInstall(tool, npm, places).then((error) => {
        installs.set(tool.id, { running: false, error });
        notify();
      });
      return list();
    },
    async signIn(id) {
      const tool = adapter(id);
      supported();
      if (!tool.signInArgs) throw new ConnectionsError(400, `${tool.name} has no sign-in of its own here`);
      const path = findTool(tool, places, true);
      if (!path) throw new ConnectionsError(409, `${tool.name} was not found`);
      if (!linux) await openSignIn(tool, path, programs.open ?? '/usr/bin/open', places);
      else {
        await signInOnLinux(tool, path, places).catch((error: unknown) => {
          throw error instanceof NoTerminal ? new ConnectionsError(409, error.message) : error;
        });
      }
      return list();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    worker: () => connectedWorker({ places, tools: TOOLS, keychain, wsl }),
  };
}
