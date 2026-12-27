// The terminal window for a tool's own sign-in on Linux, with stand-ins for the terminals. They run anywhere.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { signInOnLinux, NoTerminal } from '../src/connections/signin.ts';
import { claude } from '../src/connections/tools/claude.ts';
import { cleanup, eventually, put, script, tempDir } from './helpers.ts';

/** A home with an odd name, the tool in it, and a folder of terminals. */
function desktop(t: TestContext, variables: Record<string, string | undefined> = { DISPLAY: ':0' }) {
  const root = realpathSync(tempDir(t));
  const home = join(root, 'it\'s "a" $HOME `x`');
  const bin = join(root, 'bin');
  put(home, { x: '' });
  const tool = script(join(home, 'claude'), '#!/bin/sh\n{ pwd; for a in "$@"; do echo "$a"; done; } > said\n');
  for (const [name, value] of Object.entries({ DISPLAY: undefined, WAYLAND_DISPLAY: undefined, OPENAI_API_KEY: 'sk-FAKE-9999', ...variables })) {
    const before = process.env[name];
    const set = (to: string | undefined) => { if (to === undefined) delete process.env[name]; else process.env[name] = to; };
    set(value);
    cleanup(t, () => set(before));
  }
  /** A terminal that notes what it got and then does `then`, with the command after its own option. */
  const terminal = (name: string, then = 'exec "$@" < /dev/null') =>
    script(join(bin, name), `#!/bin/sh\necho "${name} $1" >> '${root}/asked'\n/usr/bin/env > '${root}/env'\ncase "$1" in -e|--) shift;; esac\n${then}\n`);
  const places = { dataDir: join(root, 'data'), home, path: bin };
  const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : '');
  return { home, tool, terminal, places, asked: () => read(join(root, 'asked')), env: () => read(join(root, 'env')), said: () => read(join(home, 'said')), open: (within?: number) => signInOnLinux(claude, tool, places, within) };
}

test('the maker\'s own command, unchanged, in the home folder, in the first terminal that is there', async (t) => {
  for (const [name, option] of [['xdg-terminal-exec', '/bin/sh'], ['x-terminal-emulator', '-e'], ['gnome-terminal', '--'], ['konsole', '-e']] as const) {
    const d = desktop(t);
    d.terminal(name);
    d.terminal('konsole');
    await d.open();
    assert.equal(d.asked(), `${name} ${option}\n`);
    await eventually('it ran', 10_000, () => d.said() === `${d.home}\nauth\nlogin\n`);
    assert.doesNotMatch(d.env(), /sk-FAKE/, 'no key of the service goes to the terminal');
    assert.match(d.env(), /^DISPLAY=:0$/m);
  }
});

test('opened is a terminal that runs the script, however late, whether it stays or has returned', async (t) => {
  for (const then of ['(/bin/sleep 3; exec "$@" < /dev/null) &\nexit 0', '"$@" < /dev/null\nexec /bin/sleep 30']) {
    const d = desktop(t);
    d.terminal('xdg-terminal-exec', then);
    d.terminal('konsole');
    await d.open();
    assert.equal(d.asked(), 'xdg-terminal-exec /bin/sh\n');
    await eventually('it ran', 10_000, () => d.said() !== '');
  }
});

test('a terminal that fails, early or late, gives way to the next', async (t) => {
  for (const then of ['exit 1', '/bin/sleep 3; exit 1']) {
    const d = desktop(t, { WAYLAND_DISPLAY: 'wayland-0' });
    d.terminal('xdg-terminal-exec', then);
    d.terminal('konsole');
    await d.open();
    assert.equal(d.asked(), 'xdg-terminal-exec /bin/sh\nkonsole -e\n', then);
  }
});

test('all terminals together have one limit: then the command, and none signs in afterwards', async (t) => {
  const d = desktop(t);
  d.terminal('xdg-terminal-exec', 'exec /bin/sleep 30');
  d.terminal('konsole');
  const before = performance.now();
  await assert.rejects(() => d.open(6000), NoTerminal);
  assert.ok(performance.now() - before < 8500, 'one limit, not one for each');
  assert.doesNotMatch(d.asked(), /konsole/);
  // As a terminal would that hands the script to a server of its own and gets to it late.
  execFileSync('/bin/sh', [join(d.places.dataDir, 'sign-in/claude.sh')], { stdio: 'ignore' });
  assert.equal(d.said(), '');
});

test('no terminal, or no desktop: the command to run is given', async (t) => {
  for (const [variables, terminals] of [[{ DISPLAY: ':0' }, []], [{ DISPLAY: ':0' }, ['konsole']], [{}, ['xdg-terminal-exec']]] as const) {
    const d = desktop(t, variables);
    for (const name of terminals) d.terminal(name, 'exit 1');
    await assert.rejects(d.open, (error: Error) => {
      assert.ok(error instanceof NoTerminal);
      assert.equal(error.message, `No terminal window could be opened. Run this yourself in a terminal: '${d.tool.replaceAll("'", `'\\''`)}' auth login`);
      return true;
    });
    assert.equal(d.said(), '');
    if (!('DISPLAY' in variables)) assert.equal(d.asked(), '', 'no terminal is tried without a desktop');
  }
});
