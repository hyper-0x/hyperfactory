import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { toolsFolder } from './shared-tools.ts';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { dirname, join, sep } from 'node:path';
import type { PinnedWorker, Selection, ToolUse, Worker } from '../contract.ts';
import { demoWorker } from '../engine/demo-worker.ts';
import { LOCKED_ENV } from '../engine/git.ts';
import { serveInternet } from '../engine/internet.ts';
import { LOG_LIMIT } from '../engine/process.ts';
import { linuxCannot, linuxFailure } from '../engine/sandbox-linux.ts';
import { notStarted, sandboxed } from '../engine/sandbox.ts';
import { newMarker, runStage } from '../engine/sweep.ts';
import { findTool, signInStatus, toolEnv, version } from './detect.ts';
import type { Places } from './detect.ts';
import type { Keychain } from './keychain.ts';
import { buildPrompt, reviewPrompt } from './prompts.ts';
import { redact } from './redact.ts';
import { readSelection } from './selection.ts';
import type { ToolAdapter } from './tools/adapter.ts';

// A tool starts git itself, in the copy and outside our sandbox. These reach every git below it: ours, no
// hooks, no fsmonitor, no `git status` inside a submodule's folder, and a wait for a lock on the refs.
const GIT_SETTINGS = {
  ...LOCKED_ENV,
  GIT_CONFIG_COUNT: '4',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: '/dev/null',
  GIT_CONFIG_KEY_1: 'core.fsmonitor',
  GIT_CONFIG_VALUE_1: 'false',
  GIT_CONFIG_KEY_2: 'diff.ignoreSubmodules',
  GIT_CONFIG_VALUE_2: 'all',
  GIT_CONFIG_KEY_3: 'reftable.lockTimeout',
  GIT_CONFIG_VALUE_3: '60000',
};

/** Where git keeps what it knows of the copy, read before the tool could have changed the copy's `.git`. */
function gitFolder(worktree: string): string | undefined {
  const link = join(worktree, '.git');
  if (!lstatSync(link, { throwIfNoEntry: false })?.isFile()) return undefined;
  return /^gitdir: (.*)\n$/s.exec(readFileSync(link, 'utf8'))?.[1];
}

const LINUX = process.platform === 'linux';
export const WINDOWS_REFUSAL = 'AI tools do not work on Windows yet.';

// Event streams repeat much of the conversation; the engine limits the final text itself.
const OUTPUT_LIMIT = 50_000_000;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer().once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** What a wrapped tool must read to start: the program as found, and the package or folder it is part of. */
export function programFolders(programs: string[], home: string): string[] {
  return programs.flatMap((program) => {
    const file = realpathSync.native(program);
    const modules = `${sep}node_modules${sep}`;
    const at = file.indexOf(modules);
    const folder = at < 0 ? dirname(file) : file.slice(0, at + modules.length - 1);
    // Never the home folder or one above it.
    return [program, `${home}${sep}`.startsWith(`${folder}${sep}`) ? file : folder];
  });
}

interface StageResult {
  exitCode: number | null;
  text: string;
  log: string;
  use: ToolUse;
}

export function connectedWorker(deps: {
  places: Places;
  tools: ToolAdapter[];
  keychain: Keychain;
  wsl: boolean;
}): Worker {
  const { places, keychain } = deps;

  async function stage(
    selection: Selection,
    mode: 'build' | 'review',
    prompt: string,
    worktreePath: string,
    signal: AbortSignal,
  ): Promise<StageResult> {
    const { tool: id, auth, provider, model } = selection;
    const use: ToolUse = { tool: id, version: null, billing: auth === 'key' ? 'key' : 'unknown', provider, model, usage: null };
    const stop = (message: string): StageResult => ({ exitCode: null, text: message, log: message, use });
    const tool = deps.tools.find((t) => t.id === id);
    if (!tool) throw new Error(`no adapter for ${id}`);
    // Before the tool is looked for: a selection may have come with the data folder.
    if (deps.wsl) return stop(WINDOWS_REFUSAL);
    if (process.platform !== 'darwin' && !LINUX) return stop(`${tool.name} works on macOS and Linux only. Choose another tool on the Connections screen.`);

    const cannot = tool.wrap && LINUX ? linuxCannot() : null;
    if (cannot) throw new Error(`The sandbox for ${tool.name} cannot work here, so ${tool.name} was not run: ${cannot}`);
    const path = findTool(tool, places, provider === null);
    if (!path) return stop(`${tool.name} was not found. Install it, or choose another tool, on the Connections screen.`);
    use.version = await version(tool, path, places, signal);

    if (provider === null && tool.tested && use.version === null) return stop(`${tool.name} did not say its version, so it was not run. Try again.`);
    if (provider === null && tool.tested && !tool.tested(use.version)) {
      return stop(`Hyperfactory uses ${tool.name} ${tool.install!.version} for your sign-in. Install it on the Connections screen; your own ${tool.name} stays as it is.`);
    }

    let key: string | null = null;
    if (provider !== null) {
      key = await keychain.read(provider);
      if (key === null) return stop(`No ${provider} key is saved. Add it on the Connections screen.`);
    } else {
      const status = await signInStatus(tool, path, places, signal);
      if (status.signIn === 'out') {
        return stop([`${tool.name} is signed out. Sign in on the Connections screen.`, tool.signedOutHint].filter(Boolean).join(' '));
      }
      if (status.signIn === 'unsupported') return stop(status.reason ?? `${tool.name} is signed in in a way that is not supported yet.`);
      use.billing = status.billing;
    }
    const port = tool.loopback ? await freePort() : null;
    signal.throwIfAborted();

    const states = join(places.dataDir, 'state', id);
    mkdirSync(states, { recursive: true });
    const stateDir = mkdtempSync(join(states, 'stage-'));
    try {
      const temporary = join(stateDir, 'tmp');
      mkdirSync(temporary);
      const marker = newMarker();
      // A link to a folder on the way would be closed inside the sandbox.
      const program = tool.wrap ? realpathSync.native(path) : path;
      if (key === null && tool.renew) {
        const why = await tool.renew({ program: path, env: toolEnv(places), home: places.home, cwd: temporary, signal });
        if (why) return stop(why);
        signal.throwIfAborted();
      }
      const call = tool.prepare({ mode, model, provider, key, stateDir, home: places.home, worktree: worktreePath, marker, program, port });
      for (const [name, content] of Object.entries(call.files)) {
        mkdirSync(dirname(join(stateDir, name)), { recursive: true });
        writeFileSync(join(stateDir, name), content);
      }
      let { command } = call;
      const env: Record<string, string> = { ...toolEnv(places), ...call.env, ...GIT_SETTINGS, TMPDIR: temporary };
      const gitDir = gitFolder(worktreePath);
      // Outside our sandbox a tool's git must not follow the copy's `.git`, which the tool can rewrite. Inside
      // it, a shell's own repositories must stay its own.
      if (gitDir && !tool.wrap) Object.assign(env, { GIT_DIR: gitDir, GIT_WORK_TREE: worktreePath });
      if (tool.wrap) {
        // The tool's home is new with every stage: nothing it writes there reaches the user or a later stage.
        env.HOME = join(stateDir, 'home');
        mkdirSync(env.HOME);
        const shown = (call.shown ?? []).map(({ at, file }) => ({ from: file, at: join(stateDir, at) }));
        // On Linux the file is shown at a place that has to be there; on macOS a link leads to it.
        for (const { from, at } of shown) {
          if (LINUX) writeFileSync(at, '', { flag: 'wx' });
          else symlinkSync(from, at);
        }
        command = sandboxed(command, {
          writable: [...(mode === 'build' ? [worktreePath] : []), stateDir],
          // The factory's repository, which the copy's git reads; the rest of the data folder stays closed.
          readable: [worktreePath, ...(gitDir ? [dirname(dirname(gitDir))] : []), ...programFolders([path, process.execPath], realpathSync.native(homedir()))],
          shown,
          // A tools folder that could not be made holds nothing to close, and the Linux sandbox needs what it closes.
          closed: [places.dataDir, toolsFolder(places.dataDir, places.tools)].filter((folder) => existsSync(folder)),
          network: 'internet',
          ...(port === null ? {} : { loopbackPort: port }),
        });
      }
      // One pipe for both streams: a key cannot be split by the other stream's text, and the log is cut
      // only after the key has been taken out.
      const result = await runStage(['/bin/sh', '-c', 'exec "$@" 2>&1', 'sh', ...command], {
        cwd: worktreePath,
        signal,
        input: prompt,
        replaceEnv: env,
        keepStdout: true,
        maxStdout: OUTPUT_LIMIT,
        // A Linux sandbox has no network but the one served here.
        ...(tool.wrap && LINUX ? { link: (socket) => serveInternet(socket, { refused: call.refused }) } : {}),
      }, { marker, folders: [worktreePath, stateDir] });
      // The sandbox's own words, and nothing before them: the tool was not run, and never is without its sandbox.
      if (tool.wrap && LINUX && notStarted(result.exitCode, result.log)) {
        throw new Error(`The sandbox for ${tool.name} did not start, so ${tool.name} was not run. ${linuxFailure(redact(result.log, key))}`);
      }
      // A cut can leave the start of a key at the end.
      const raw = result.overflow && key !== null ? result.stdout.slice(0, -key.length) : result.stdout;
      const all = redact(raw, key);
      const output = tool.read(all);
      const text = redact(output.text, key);
      const error = output.error === null ? null : redact(output.error, key);
      use.usage = output.usage;
      use.model = model ?? (output.model === null ? null : redact(output.model, key));
      const failed = result.overflow || error !== null;
      const exitCode = failed && result.exitCode === 0 ? 1 : result.exitCode;
      const tail = all || redact(result.log, key);
      // The reason goes last: a log is cut from the front.
      const reason = result.overflow ? 'too much output' : error;
      const log = exitCode === 0 ? text || tail : [tail.slice(-LOG_LIMIT / 2), reason?.slice(0, LOG_LIMIT / 2 - 1)].filter(Boolean).join('\n');
      return { exitCode, text, log: log.slice(-LOG_LIMIT), use };
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  }

  const nothing = 'No tool is chosen. Choose one on the Connections screen.';
  const demo = demoWorker();

  return {
    unready: () => (readSelection(places.dataDir) ? null : nothing),
    pin(): PinnedWorker {
      const selection = readSelection(places.dataDir);
      if (!selection) {
        return {
          usesKey: false,
          runsCommands: false,
          build: async () => ({ exitCode: null, log: nothing, use: null }),
          review: async () => ({ exitCode: null, output: nothing, use: null }),
        };
      }
      if (selection.tool === 'demo') return demo.pin();
      return {
        usesKey: selection.auth === 'key',
        runsCommands: deps.tools.some((t) => t.id === selection.tool && t.runsCommands),
        async build(input, signal) {
          const { exitCode, log, use } = await stage(selection, 'build', buildPrompt(input.run), input.worktreePath, signal);
          return { exitCode, log, use };
        },
        async review(input, signal) {
          const prompt = reviewPrompt(input.run, input.diff);
          const { exitCode, text, log, use } = await stage(selection, 'review', prompt, input.worktreePath, signal);
          // A failed review's output is the log, which ends with the reason.
          return { exitCode, output: exitCode === 0 ? text : log, use };
        },
      };
    },
  };
}
