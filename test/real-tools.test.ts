// A real tool, in our sandbox, with an invented key and a pretend model server: it is told to run a command and to
// change a file, and we look at what happened. Only where FACTORY_TOOLS names a data folder with the tools
// installed as the service installs them (on GitHub: the ci workflow). There a tool that is missing fails; on a
// computer of one's own it is skipped. Stand-ins cannot show what a real tool needs of the sandbox.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { installFolder } from '../src/connections/detect.ts';
import { writeSelection } from '../src/connections/selection.ts';
import { codex } from '../src/connections/tools/codex.ts';
import { opencode } from '../src/connections/tools/opencode.ts';
import { pi } from '../src/connections/tools/pi.ts';
import type { ToolAdapter } from '../src/connections/tools/adapter.ts';
import { connectedWorker } from '../src/connections/worker.ts';
import type { Run, Selection } from '../src/contract.ts';
import { linux, mac, node, put, tempDir } from './helpers.ts';

const tools = process.env.FACTORY_TOOLS ?? '';
const KEY = 'sk-invented-0000';

// Speaks the Responses API. `steps` are asked for one after the other: a step is done when its answer comes back.
const SERVER = `
const fs = require('node:fs');
const [host, port, log, ready, steps] = process.argv.slice(2);
const patch = '*** Begin Patch\\n*** Update File: note.txt\\n@@\\n-before\\n+after\\n*** End Patch\\n';
function call(step, tools, n) {
  const has = (name) => tools.find((t) => t.name === name);
  // codex: one tool that runs JavaScript, from which its own tools are called.
  if (has('exec')?.type === 'custom') {
    const js = step === 'command' ? 'text(await tools.exec_command({ cmd: "echo ran > ran.txt && ./starts >> ran.txt && cat ran.txt" }))' : 'text(await tools.apply_patch(' + JSON.stringify(patch) + '))';
    return { type: 'custom_tool_call', id: 'ct_' + n, call_id: 'call_' + n, name: 'exec', input: js, status: 'completed' };
  }
  const as = (name, args) => ({ type: 'function_call', id: 'fc_' + n, call_id: 'call_' + n, name, arguments: JSON.stringify(args), status: 'completed' });
  const shell = (command) => has('exec_command') ? as('exec_command', { cmd: command }) : has('shell_command') ? as('shell_command', { command }) : has('shell') ? as('shell', { command: ['bash', '-lc', command] }) : as('bash', { command });
  if (step === 'command') return shell('echo ran > ran.txt && ./starts >> ran.txt && cat ran.txt');
  if (step === 'search') return as('grep', { pattern: 'before' });
  if (has('apply_patch')) return has('apply_patch').type === 'custom' ? { type: 'custom_tool_call', id: 'ct_' + n, call_id: 'call_' + n, name: 'apply_patch', input: patch, status: 'completed' } : as('apply_patch', { input: patch });
  if (has('patch')) return as('patch', { [Object.keys(has('patch').parameters.properties)[0]]: patch });
  if (has('write')) { const p = has('write').parameters?.properties ?? {}; return as('write', { [p.filePath ? 'filePath' : p.file_path ? 'file_path' : 'path']: 'edited.txt', content: 'after\\n' }); }
  return shell("apply_patch <<'END'\\n" + patch + 'END');
}
require('node:http').createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk)).on('end', () => {
    let asked = {};
    try { asked = JSON.parse(body); } catch {}
    const flat = (list) => (list ?? []).flatMap((t) => (t.type === 'namespace' ? flat(t.tools) : [t]));
    const tools = flat([...(asked.tools ?? []), ...(Array.isArray(asked.input) ? asked.input : []).flatMap((i) => (i.type === 'additional_tools' ? i.tools : []))]);
    const outputs = (Array.isArray(asked.input) ? asked.input : []).filter((i) => /_call_output$/.test(i.type));
    fs.appendFileSync(log, JSON.stringify({ url: request.method + ' ' + request.url, tools: tools.map((t) => t.name ?? t.type), outputs: outputs.map((o) => JSON.stringify(o.output).slice(0, 400)) }) + '\\n');
    if (request.method !== 'POST' || !request.url.includes('responses')) return response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"message":"no"}}');
    const n = outputs.length;
    const step = tools.length ? steps.split(',')[n] : undefined;
    const item = step ? call(step, tools, n) : { type: 'message', id: 'msg_' + n, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'DONE', annotations: [] }] };
    let sequence = 0;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, rest) => response.write('event: ' + type + '\\ndata: ' + JSON.stringify({ type, sequence_number: sequence++, ...rest }) + '\\n\\n');
    const whole = { id: 'resp_' + n, object: 'response', created_at: 1, model: asked.model ?? 'm', output: [] };
    send('response.created', { response: { ...whole, status: 'in_progress' } });
    send('response.output_item.added', { output_index: 0, item: item.type === 'message' ? { ...item, status: 'in_progress', content: [] } : { ...item, status: 'in_progress', ...(item.arguments ? { arguments: '' } : { input: '' }) } });
    if (item.type === 'message') {
      const at = { item_id: item.id, output_index: 0, content_index: 0 };
      send('response.content_part.added', { ...at, part: { type: 'output_text', text: '', annotations: [] } });
      send('response.output_text.delta', { ...at, delta: 'DONE' });
      send('response.output_text.done', { ...at, text: 'DONE' });
      send('response.content_part.done', { ...at, part: item.content[0] });
    } else if (item.arguments) {
      send('response.function_call_arguments.delta', { item_id: item.id, output_index: 0, delta: item.arguments });
      send('response.function_call_arguments.done', { item_id: item.id, output_index: 0, arguments: item.arguments });
    }
    send('response.output_item.done', { output_index: 0, item });
    send('response.completed', { response: { ...whole, status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
    response.end();
  });
}).listen(Number(port), host, () => fs.writeFileSync(ready, ''));
`;

// The server is started inside the sandbox, beside the tool: from there nothing of this computer can be reached. On
// Linux the sandbox has a network of its own; on macOS it opens the one port the worker picks for a tool that talks
// to a server on this computer. OpenCode needs that one for its own, so it is tried on Linux only.
const START = '"$1" "$2" "$3" "$4" "$5" "$6" "$7" </dev/null >/dev/null 2>&1 &\nwhile ! [ -e "$6" ]; do /bin/sleep 0.1; done\nshift 7\nexec "$@"';
const PORT = 18999;

// A Rust program that starts a program the way cargo does, which Rust's standard library does through a pair of
// seqpacket sockets: the command the tool is told to run starts it.
const STARTS = `use std::os::unix::process::CommandExt;
fn main() {
    let mut echo = std::process::Command::new("/bin/echo");
    unsafe { echo.arg("started").pre_exec(|| Ok(())) };
    assert!(echo.status().expect("could not start a program").success());
}
`;

/** The adapter as it is, with its provider's address changed to the pretend server. */
function pointed(tool: ToolAdapter, log: string, steps: string): ToolAdapter {
  const host = '127.0.0.1';
  return {
    ...tool,
    loopback: tool.loopback || mac,
    prepare(options) {
      const port = mac ? options.port! : PORT;
      const url = `http://${host}:${port}/v1`;
      const call = tool.prepare(options);
      const files: Record<string, string> = { ...call.files, 'model.cjs': SERVER };
      let { command } = call;
      if (tool.id === 'codex') command = [...command.slice(0, -1), '-c', `openai_base_url="${url}"`, '-'];
      if (tool.id === 'pi') files['models.json'] = JSON.stringify({ providers: { openai: { baseUrl: url } } });
      if (tool.id === 'opencode') files['config/opencode.json'] = JSON.stringify({ ...JSON.parse(files['config/opencode.json']!), providers: { openai: { settings: { baseURL: url }, models: { 'gpt-5': {} } } } });
      command = ['/bin/sh', '-c', START, 'sh', node, join(options.stateDir, 'model.cjs'), host, String(port), log, join(options.stateDir, 'ready'), steps, ...command];
      return { ...call, command, files, env: { ...call.env, ...(tool.id === 'opencode' ? { OPENAI_BASE_URL: url } : {}) } };
    },
  };
}

describe('a real tool runs a command and changes a file', { skip: (!(linux || mac) || !tools) && 'only with FACTORY_TOOLS' }, () => {
  for (const [tool, model, steps] of [[codex, null, 'command,edit'], [opencode, 'gpt-5', 'command,search,edit'], [pi, 'gpt-5', 'command,search,edit']] as const) {
    test(tool.name, { timeout: 240_000, skip: (mac && tool === opencode && 'see above') || (!process.env.CI && !existsSync(join(tools, 'tools', tool.id)) && 'not installed') }, async (t) => {
      const root = tempDir(t);
      const [home, work] = ['home', 'work'].map((name) => {
        mkdirSync(join(root, name));
        return join(root, name);
      }) as [string, string];
      put(work, { 'note.txt': 'before\n' });
      put(root, { 'starts.rs': STARTS });
      if (tool === codex) execFileSync('rustc', ['--edition', '2021', '-o', join(work, 'starts'), join(root, 'starts.rs')], { stdio: 'inherit' });
      const log = join(work, 'model.log');
      writeSelection(tools, { tool: tool.id, auth: 'key', provider: 'openai', model } as Selection);
      const places = { dataDir: tools, home, path: '/usr/bin:/bin' };
      assert.ok(existsSync(join(installFolder(places, tool), tool.install!.bin)), `${tool.name} is not installed`);
      const keychain = { has: async () => true, read: async () => KEY, save: async () => {}, remove: async () => {} };
      const worker = connectedWorker({ places, tools: [pointed(tool, log, steps)], keychain, wsl: false });
      const run = { id: 'r1', title: 'note', description: 'change the note', state: 'BUILDING', attempt: 1, triesUsed: 1, feedback: null } as Run;
      const got = await worker.pin().build({ run, worktreePath: work }, AbortSignal.timeout(180_000));

      const asked = existsSync(log) ? readFileSync(log, 'utf8') : '';
      t.diagnostic(`exit ${got.exitCode}\n${asked}\n${got.log.slice(-1500)}`);
      const ran = existsSync(join(work, 'ran.txt'));
      const changed = () => assert.equal(readFileSync(join(work, 'note.txt'), 'utf8'), 'after\n');
      if (tool === codex) {
        assert.equal(readFileSync(join(work, 'ran.txt'), 'utf8'), 'ran\nstarted\n');
        changed();
      } else {
        // We give these two no shell (SPEC.md, "Limits on agents").
        assert.equal(ran, false);
        if (tool === opencode) changed();
        else assert.equal(readFileSync(join(work, 'edited.txt'), 'utf8'), 'after\n');
        // macOS has no ripgrep, which the search of these two starts.
        if (linux) assert.match(asked, /note\.txt[^\n]*before/);
      }
      assert.equal(got.exitCode, 0, got.log);
    });
  }
});
