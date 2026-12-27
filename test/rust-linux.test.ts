// Linux: what a check has of Rust in its empty home folder.
// Linux: a check's home folder is empty. Rust as rustup installs it is put back (check.ts), never `~/.cargo` as a whole,
// and the test before a build says no to a program that checks cannot see.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, symlinkSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { runCheck } from '../src/engine/check.ts';
import { canStart, unseen } from '../src/engine/prepare.ts';
import { cleanup, initRepo, linux, put, script, tempDir } from './helpers.ts';

function environment(t: TestContext, values: Record<string, string | undefined>): void {
  const set = (all: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(all)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  const before = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  set(values);
  cleanup(t, () => set(before));
}

function folders(t: TestContext) {
  const root = tempDir(t);
  const [home, copy, temp] = ['home', 'copy', 'temp'].map((name) => {
    mkdirSync(join(root, name));
    return join(root, name);
  }) as [string, string, string];
  const check = (command: string[]) => runCheck(command, { copy, temp, git: copy, hidden: [] }, AbortSignal.timeout(300_000));
  return { root, home, copy, temp, check };
}

describe('Rust in a check', { skip: !linux && 'Linux only' }, () => {
  for (const moved of [false, true]) {
    test(`toolchains and fetched packages are there to read, nothing else of rustup and cargo${moved ? ', also when both are moved' : ''}`, async (t) => {
      const w = folders(t);
      const [rustup, cargo] = moved ? ['r', 'c'] : ['.rustup', '.cargo'];
      put(w.home, {
        [`${rustup}/settings.toml`]: 'SETTINGS\n',
        [`${rustup}/downloads/partial`]: 'SECRET-DOWNLOAD\n',
        // On another disk, say: a link.
        'elsewhere/stable/rustc': 'TOOLCHAIN\n',
        [`${cargo}/registry/crate`]: 'REGISTRY\n',
        [`${cargo}/git/checkout`]: 'GIT\n',
        [`${cargo}/credentials.toml`]: 'SECRET-TOKEN\n',
        [`${cargo}/credentials`]: 'SECRET-OLD-TOKEN\n',
        [`${cargo}/config.toml`]: 'SECRET-CONFIG\n',
      });
      symlinkSync(join(w.home, 'elsewhere'), join(w.home, rustup, 'toolchains'));
      environment(t, { HOME: w.home, RUSTUP_HOME: moved ? join(w.home, rustup) : undefined, CARGO_HOME: moved ? join(w.home, cargo) : undefined });
      const secrets = ['credentials.toml', 'credentials', 'config.toml'].map((name) => join(w.home, cargo, name)).concat(join(w.home, rustup, 'downloads/partial'));
      // Outside they can all be read.
      assert.match(execFileSync('cat', secrets, { encoding: 'utf8' }), /SECRET-TOKEN/);

      const result = await w.check(['/bin/sh', '-c', `
        cat "$RUSTUP_HOME/settings.toml" "$RUSTUP_HOME/toolchains/stable/rustc" "$CARGO_HOME/registry/crate" "$CARGO_HOME/git/checkout"
        cat "$@" "$CARGO_HOME"/credentials* "$CARGO_HOME"/config.toml 2>/dev/null
        grep -r SECRET "$HOME" "$CARGO_HOME" "$RUSTUP_HOME" 2>/dev/null
        for f in "$RUSTUP_HOME/toolchains/stable/rustc" "$CARGO_HOME/registry/crate" "$CARGO_HOME/git/new"; do ( : > "$f" ) 2>/dev/null && echo "WROTE $f"; done
        ( : > "$CARGO_HOME/.package-cache" ) && ( : > "$RUSTUP_HOME/new" ) && echo "OFFLINE=$CARGO_NET_OFFLINE"
      `, 'sh', ...secrets]);
      assert.equal(result.log, 'SETTINGS\nTOOLCHAIN\nREGISTRY\nGIT\nOFFLINE=true\n');
    });
  }

  test('the test before a build says no to a program that checks cannot see, and why', async (t) => {
    const w = folders(t);
    const repo = initRepo(join(w.root, 'repo'));
    for (const path of ['tools/away', 'bin/here', 'other/target']) script(join(w.home, path), '#!/bin/sh\necho ran\n');
    symlinkSync(join(w.home, 'other/target'), join(w.home, 'bin/shortcut'));
    environment(t, { HOME: w.home, PATH: [join(w.home, 'bin'), process.env.PATH].join(delimiter) });

    assert.equal(await canStart(repo, 'main', 'here', []), true);
    assert.equal((await w.check(['here'])).log, 'ran\n');
    assert.equal(unseen(repo, 'here'), undefined);
    assert.equal(unseen(repo, 'nosuchcommand'), undefined);
    for (const program of [join(w.home, 'tools/away'), 'shortcut']) {
      const path = program === 'shortcut' ? join(w.home, 'bin/shortcut') : program;
      assert.equal(execFileSync(path, { encoding: 'utf8' }), 'ran\n', 'outside it runs');
      assert.notEqual((await w.check([program])).exitCode, 0);
      assert.equal(await canStart(repo, 'main', program, []), false, program);
      assert.match(unseen(repo, program)!, new RegExp(`^Checks cannot see the program ${path}: .*PATH`));
    }
  });

  test('a settings.toml that cannot be read costs only Rust', { skip: process.getuid!() === 0 && 'root reads all' }, async (t) => {
    const w = folders(t);
    put(w.home, { '.rustup/settings.toml': 'x\n' });
    chmodSync(join(w.home, '.rustup/settings.toml'), 0);
    environment(t, { HOME: w.home, RUSTUP_HOME: undefined, CARGO_HOME: undefined });
    assert.deepEqual(await w.check(['/bin/sh', '-c', 'echo ran']), { exitCode: 0, log: 'ran\n' });
  });

  test('a program of an installed toolchain, named by its whole path, is seen', async (t) => {
    const w = folders(t);
    const repo = initRepo(join(w.root, 'repo'));
    const program = join(w.home, '.rustup/toolchains/stable/bin/tool');
    script(program, '#!/bin/sh\necho ran\n');
    environment(t, { HOME: w.home, RUSTUP_HOME: undefined, CARGO_HOME: undefined });
    assert.equal(await canStart(repo, 'main', program, []), true);
    assert.equal((await w.check([program])).log, 'ran\n');
  });

  test('what cargo says about being offline gets a word on what to do', async (t) => {
    const w = folders(t);
    put(w.home, { '.cargo/registry/x': 'x' });
    environment(t, { HOME: w.home, RUSTUP_HOME: undefined, CARGO_HOME: undefined });
    const said = 'attempting to make an HTTP request, but --offline was specified';
    const fails = await w.check(['/bin/sh', '-c', `echo "${said}"; exit 101`]);
    assert.match(fails.log, /--offline was specified\n\nHyperfactory: cargo runs offline .*cargo fetch.*only this run's change adds/);
    // Each check has a temporary folder of its own.
    for (const script of [`echo "${said}"`, 'echo other; exit 101']) assert.doesNotMatch((await folders(t).check(['/bin/sh', '-c', script])).log, /Hyperfactory/);
  });

  // With the Rust of this computer and a package from crates.io, so only where GitHub asks for it.
  test('the real cargo builds a project with a dependency', { skip: process.env.FACTORY_RUST !== '1' && 'fetches from crates.io: FACTORY_RUST=1' }, async (t) => {
    const w = folders(t);
    put(w.copy, {
      'Cargo.toml': '[package]\nname = "p"\nversion = "0.0.0"\nedition = "2021"\n[dependencies]\nitoa = "1"\n',
      'src/main.rs': 'fn main() { println!("built {}", itoa::Buffer::new().format(7)); }\n',
    });
    execFileSync('cargo', ['fetch'], { cwd: w.copy, stdio: 'inherit' });
    const result = await w.check(['cargo', 'run', '--quiet']);
    assert.deepEqual([result.exitCode, result.log.trim().split('\n').at(-1)], [0, 'built 7'], result.log);
    // A package that was never fetched: cargo's words, and ours.
    const next = folders(t);
    put(next.copy, { 'Cargo.toml': '[package]\nname = "p"\nversion = "0.0.0"\nedition = "2021"\n[dependencies]\nitoa = "1"\nryu = "1"\n', 'src/main.rs': 'fn main() {}\n' });
    const missing = await next.check(['cargo', 'build']);
    assert.match(missing.log, /ryu[^]*Hyperfactory: cargo runs offline/);
  });
});
