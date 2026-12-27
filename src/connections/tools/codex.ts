import { realpathSync } from 'node:fs';
import { dirname, join, parse } from 'node:path';
import { proxyEnv } from '../../engine/relay.ts';
import { MARKER } from '../../engine/sweep.ts';
import { jsonLines, number, object, string } from './adapter.ts';
import type { ToolAdapter } from './adapter.ts';

/** A path that may not exist yet. */
function real(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

// Its sign-in file is replaced by renaming a new one over it, which a file shown alone in the sandbox does not allow.
const KEY_ONLY = process.platform === 'linux'
  ? 'Codex on Linux works with an OpenAI API key only for now: its own sign-in cannot be renewed inside the sandbox.'
  : undefined;

export const codex: ToolAdapter = {
  id: 'codex',
  name: 'Codex',
  program: 'codex',
  providers: ['openai'],
  install: { package: '@openai/codex', version: '0.179.0', bin: 'node_modules/.bin/codex' },
  keyOnly: KEY_ONLY,
  signInArgs: KEY_ONLY ? null : ['login'],
  status: KEY_ONLY ? null : {
    args: ['login', 'status'],
    read(exitCode, _stdout, all) {
      if (exitCode === null) return { signIn: 'unknown', billing: 'unknown' };
      if (exitCode !== 0) return { signIn: 'out', billing: 'unknown' };
      return { signIn: 'in', billing: /api key/i.test(all) ? 'key' : /chatgpt/i.test(all) ? 'plan' : 'unknown' };
    },
  },
  note:
    'Codex has a shell with internet access and can send away what it can read: the code, its own sign-in or ' +
    'key, files outside your home folder, and the environment of your other programs. A process it starts and hides may go on after the ' +
    'step ends; Hyperfactory stops those it can find.',
  // macOS does not allow a sandbox inside a sandbox: ours is the only one, and its own is turned off below.
  runsCommands: true,
  wrap: true,
  loopback: false,

  prepare({ mode, model, key, stateDir, home, marker, program }) {
    // Codex follows a link to these and replaces the file behind it, so a refreshed sign-in reaches the user's own.
    // It makes both locks, one beside the real auth.json, with its extension replaced. Without one of them it renews the sign-in, cannot save
    // it, and drops the new one: the user may then be signed out for good.
    const codexHome = real(process.env.CODEX_HOME || join(home, '.codex'));
    const signIn = real(join(codexHome, 'auth.json'));
    const signInFiles = Object.entries({ 'auth.json': signIn, 'auth.lock': real(join(codexHome, 'auth.lock')), 'auth.json.lock': join(dirname(signIn), `${parse(signIn).name}.json.lock`) })
      .map(([name, file]) => ({ at: `codex/${name}`, file }));
    return {
      command: [
        program,
        'exec',
        '--json',
        '--ephemeral',
        '--skip-git-repo-check',
        '--ignore-user-config',
        '--ignore-rules',
        // Meant for running inside an outer sandbox. Never use it unwrapped. Review is read-only because
        // our sandbox is not given the worktree.
        '--dangerously-bypass-approvals-and-sandbox',
        '-c', 'shell_environment_policy.inherit="core"',
        '-c', `shell_environment_policy.set.${MARKER}="${marker}"`,
        // On Linux its shell too has no way out but the relay, and "core" hands on no proxy variable.
        ...(process.platform === 'linux' ? Object.entries(proxyEnv()).flatMap(([name, value]) => ['-c', `shell_environment_policy.set.${name}="${value}"`]) : []),
        // The builder can write AGENTS.md and skills: the reviewer takes neither.
        ...(mode === 'review' ? ['-c', 'project_doc_max_bytes=0', '-c', 'skills.include_instructions=false'] : []),
        ...(model ? ['-m', model] : []),
        '-',
      ],
      env: { CODEX_HOME: join(stateDir, 'codex'), ...(key === null ? {} : { CODEX_API_KEY: key }) } as Record<string, string>,
      // Codex wants the folder to be there.
      files: { 'codex/.factory': '' },
      signInFiles: key === null ? signInFiles : [],
    };
  },

  read(output) {
    let text = '';
    let error: string | null = null;
    const total = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: null };
    let turns = 0;
    for (const event of jsonLines(output)) {
      const item = object(event.item);
      if (event.type === 'item.completed' && item.type === 'agent_message') text = string(item.text);
      if (event.type === 'error') error = string(event.message) || 'codex reported an error';
      if (event.type === 'turn.failed') error = string(object(event.error).message) || 'codex turn failed';
      if (event.type === 'turn.completed') {
        const usage = object(event.usage);
        turns += 1;
        // input_tokens already includes the cached ones.
        total.inputTokens += number(usage.input_tokens);
        total.cachedInputTokens += number(usage.cached_input_tokens);
        total.outputTokens += number(usage.output_tokens);
        error = null; // an earlier `error` was a retry that worked
      }
    }
    if (!turns) error ??= 'codex did not finish a turn';
    return { text, error, usage: turns ? total : null, model: null };
  },
};
