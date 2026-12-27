// Looking at a project folder and saving its setup.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { parseConfig } from '../src/core/guards.ts';
import { git, initRepo, node, put, tempDir } from './helpers.ts';

/** Runs src/project.ts as the desktop app does, with its own app data folder. */
function factory(t: TestContext) {
  const root = realpathSync.native(tempDir(t));
  const appData = join(root, 'app data');
  const call = (args: string[], input?: unknown, env: NodeJS.ProcessEnv = {}) => {
    const done = spawnSync(node, [join(import.meta.dirname, '../src/project.ts'), ...args], {
      env: { PATH: process.env.PATH, HOME: root, FACTORY_APP_DATA: appData, ...env },
      input: input === undefined ? '' : JSON.stringify(input),
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(done.status, 0, done.stderr);
    assert.match(done.stdout, /^[^\n]*\n$/, 'one line');
    return JSON.parse(done.stdout);
  };
  const look = (folder: string) => call(['look', folder]);
  const save = (folder: string, more: object = {}) =>
    call(['save'], { folder, baseBranch: 'main', checks: ['npm test'], protectedPaths: [], ...more });
  return { root, appData, call, look, save };
}

const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

describe('look', { concurrency: 4 }, () => {
  for (const name of ['with spaces', `it's "quoted"`, 'café-éàü', '-dash', '$(touch x);&']) {
    test(`a project in a folder named ${name}`, (t) => {
      const f = factory(t);
      const repo = initRepo(join(f.root, name));
      const seen = f.look(repo);
      assert.deepEqual(seen, { ok: true, folder: repo, branches: ['main'], branch: 'main', checks: [], protectedPaths: [], checkFolders: [], saved: null });
      const done = f.save(repo);
      assert.equal(done.ok, true, done.why);
      assert.ok(parseConfig(read(done.config)).ok);
      assert.match(basename(dirname(done.config)), /^[a-z0-9-]+-[0-9a-f]{16}$/);
      assert.equal(f.look(repo).saved, done.config);
    });
  }

  test('not a folder, not a project, git\'s own folder', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r'));
    put(f.root, { 'plain/a': 'x' });
    for (const [path, why] of [
      [join(f.root, 'nope'), /not a folder/],
      [join(repo, 'README.md'), /not a folder/],
      ['relative', /not a folder/],
      [join(f.root, 'plain'), /not a git project/],
      [join(repo, '.git'), /git's own folder/],
    ] as const) {
      const seen = f.look(path);
      assert.equal(seen.ok, false, path);
      assert.match(seen.why, why);
    }
  });

  test('a subfolder offers the top', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r x'));
    const seen = f.look(join(repo, 'src'));
    assert.equal(seen.ok, false);
    assert.equal(seen.top, repo);
    assert.equal(f.save(join(repo, 'src')).ok, false);
  });

  test('no commit yet', (t) => {
    const f = factory(t);
    mkdirSync(join(f.root, 'r'));
    git(join(f.root, 'r'), 'init', '-q', '-b', 'main');
    assert.match(f.look(join(f.root, 'r')).why, /no commit yet/);
  });

  test('a symlink is the folder it points to', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r'));
    symlinkSync(repo, join(f.root, 'link'));
    assert.equal(f.look(join(f.root, 'link')).folder, repo);
    assert.equal(f.save(join(f.root, 'link')).config, f.save(repo).config);
  });

  test('a linked worktree and a bare repository', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r'));
    git(repo, 'worktree', 'add', '-q', '-b', 'side', join(f.root, 'w'));
    const tree = f.look(join(f.root, 'w'));
    assert.equal(tree.folder, join(f.root, 'w'));
    assert.equal(tree.branch, 'side');
    assert.deepEqual(tree.branches.sort(), ['main', 'side']);
    git(f.root, 'clone', '-q', '--bare', repo, join(f.root, 'bare.git'));
    const bare = f.look(join(f.root, 'bare.git'));
    assert.equal(bare.ok, true, bare.why);
    assert.equal(bare.branch, 'main');
  });

  test('a detached HEAD takes main', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r'));
    git(repo, 'checkout', '-q', '--detach');
    git(repo, 'branch', 'aaa');
    assert.equal(f.look(repo).branch, 'main');
  });

  test('runs nothing the project names', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r'));
    const ran = join(f.root, 'ran');
    const program = join(f.root, 'program.sh');
    writeFileSync(program, `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
    for (const key of ['core.fsmonitor', 'core.pager', 'core.sshCommand', 'core.editor']) git(repo, 'config', key, program);
    mkdirSync(join(f.root, 'hooks'));
    git(repo, 'config', 'core.hooksPath', join(f.root, 'hooks'));
    assert.equal(f.look(repo).ok, true);
    assert.equal(f.save(repo).ok, true);
    assert.equal(existsSync(ran), false);
  });

  for (const [name, spoil, why] of [
    [
      'whose .git leads elsewhere',
      (repo: string, root: string) => {
        const other = initRepo(join(root, 'other'));
        rmSync(join(repo, '.git'), { recursive: true });
        writeFileSync(join(repo, '.git'), `gitdir: ${join(other, '.git')}\n`);
      },
      /^The project's \.git leads to a git folder that is not its own/,
    ],
    ['with a branch "factory"', (repo: string) => git(repo, 'branch', 'factory'), /^The project has a branch called "factory"/],
    [
      'that sets core.attributesFile',
      (repo: string) => git(repo, 'config', 'core.attributesFile', 'mine'),
      /^The project sets core\.attributesFile/,
    ],
  ] as const) {
    test(`a project ${name} is refused as a start would, and nothing is saved`, (t) => {
      const f = factory(t);
      const repo = initRepo(join(f.root, 'r'));
      spoil(repo, f.root);
      for (const done of [f.look(repo), f.save(repo)]) {
        assert.equal(done.ok, false);
        assert.match(done.why, why);
      }
      assert.equal(existsSync(f.appData), false);
    });
  }

  /** A `git` first in PATH: it notes what it may fetch with, and can fail in place of the real one. */
  function standIn(f: ReturnType<typeof factory>, then: string) {
    const bin = join(f.root, 'bin');
    const seen = join(f.root, 'seen');
    mkdirSync(bin);
    const real = spawnSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$GIT_ALLOW_PROTOCOL $GIT_NO_LAZY_FETCH" >> '${seen}'\n${then.replace('REAL', `'${real}'`)}\n`, { mode: 0o755 });
    return { env: { PATH: `${bin}:${process.env.PATH}` }, seen: () => readFileSync(seen, 'utf8').trim().split('\n') };
  }

  test('git may fetch from nowhere', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r'));
    const git = standIn(f, 'exec REAL "$@"');
    assert.equal(f.call(['look', repo], undefined, git.env).ok, true);
    assert.equal(f.call(['save'], { folder: repo, baseBranch: 'main', checks: ['true'], protectedPaths: [] }, git.env).ok, true);
    assert.deepEqual([...new Set(git.seen())], ['none 1']);
  });

  test('a git that fails is not called "no git project"', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r'));
    const seen = f.call(['look', repo], undefined, standIn(f, 'echo "fatal: unable to read tree" >&2; exit 128').env);
    assert.match(seen.why, /git could not read this folder/i);
    assert.doesNotMatch(seen.why, /not a git project/);
  });

  test('suggests checks by the files there', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r'), { 'package.json': '{"scripts":{"test":"node --test"}}', 'Cargo.toml': '', 'go.mod': '' });
    assert.deepEqual(f.look(repo).checks, ['npm test', 'cargo test', 'go test ./...']);
    for (const pkg of ['{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}', '{"scripts":{}}', 'not json', 'null']) {
      const other = initRepo(join(f.root, `p${pkg.length}`), { 'package.json': pkg });
      assert.deepEqual(f.look(other).checks, [], pkg);
    }
    const endless = initRepo(join(f.root, 'z'));
    symlinkSync('/dev/zero', join(endless, 'package.json'));
    symlinkSync('Cargo.toml', join(endless, 'Cargo.toml'));
    assert.deepEqual(f.look(endless).checks, []);
  });

  test('fills in the folders the checks need, and keeps what the person made of them', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r'), { '.gitignore': 'node_modules\n', 'web/a': 'x' });
    put(repo, { 'node_modules/x/i.js': '', 'web/node_modules/y/i.js': '' });
    assert.deepEqual(f.look(repo).checkFolders, ['node_modules', 'web/node_modules']);
    const done = f.save(repo, { checks: ['git status'], checkFolders: ['web/node_modules', ' '] });
    assert.deepEqual(read(done.config).checkFolders, ['web/node_modules'], done.why);
    assert.deepEqual(f.look(repo).checkFolders, ['web/node_modules']);
    assert.deepEqual(read(f.save(repo, { checks: ['git status'], checkFolders: [] }).config).checkFolders, []);
    assert.deepEqual(f.look(repo).checkFolders, [], 'none chosen is remembered');
    assert.match(f.save(repo, { checks: ['git status'], checkFolders: ['../x'] }).why, /inside the project/);
  });

  test('says to install the packages that are named and not there', (t) => {
    const f = factory(t);
    const pkg = '{"scripts":{"test":"node --test"},"devDependencies":{"x":"1"}}';
    const repo = initRepo(join(f.root, 'r'), { 'package.json': pkg, '.gitignore': 'node_modules\n' });
    assert.match(f.look(repo).advice, /npm install/);
    assert.deepEqual(f.look(repo).checkFolders, ['node_modules'], 'the checks need them once they are installed');
    put(repo, { 'node_modules/x/index.js': '' });
    assert.equal(f.look(repo).advice, undefined);
    const none = initRepo(join(f.root, 'n'), { 'package.json': '{"dependencies":{}}' });
    assert.equal(f.look(none).advice, undefined);
  });

  test('a project whose packages yarn keeps elsewhere needs no node_modules', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r'), { 'package.json': '{"dependencies":{"x":"1"}}', '.pnp.cjs': '' });
    const seen = f.look(repo);
    assert.equal(seen.advice, undefined);
    assert.deepEqual(seen.checkFolders, []);
  });

  test('judges an unignored node_modules by the base branch, and still suggests it', (t) => {
    const f = factory(t);
    const note = /git does not ignore node_modules on the branch main\. Add node_modules\/ to \.gitignore and commit it there, so that the checks can use the installed packages\./;
    const repo = initRepo(join(f.root, 'm'), { 'package.json': '{"dependencies":{"x":"1"}}' });
    assert.match(f.look(repo).advice, /npm install/);
    assert.match(f.look(repo).advice, note);
    assert.deepEqual(f.look(repo).checkFolders, ['node_modules']);
    // Ignored in the open checkout only: the run would not have it.
    put(repo, { '.gitignore': 'node_modules/\n', 'node_modules/x/index.js': '' });
    assert.match(f.look(repo).advice, note);
    assert.deepEqual(f.look(repo).checkFolders, ['node_modules']);
    git(repo, 'checkout', '-q', '-b', 'work');
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-q', '-m', 'ignore');
    assert.equal(f.call(['look', repo, 'work']).advice, undefined);
    assert.match(f.call(['look', repo, 'main']).advice, note);
    // Ignored on the base branch, not in the open checkout.
    git(repo, 'checkout', '-q', 'main');
    const seen = f.call(['look', repo, 'work']);
    assert.deepEqual([seen.branch, seen.advice, seen.checkFolders], ['work', undefined, ['node_modules']]);
  });

  test('without git it says what to do', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r'));
    const seen = f.call(['look', repo], undefined, { PATH: join(f.root, 'empty') });
    assert.match(seen.why, /xcode-select --install/);
  });
});

describe('save', { concurrency: 4 }, () => {
  test('splits a check into words, never through a shell', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r'));
    const lines = ['npm   test', `sh -c "a && b"`, `node -e 'say("x y")'`, `echo $HOME;ls "it's" a"b c"d`];
    const done = f.save(repo, { checks: [...lines, '  '] });
    const commands = read(done.config).checks.map((c: { command: string[] }) => c.command);
    assert.deepEqual(commands, [
      ['npm', 'test'], ['sh', '-c', 'a && b'], ['node', '-e', 'say("x y")'], ['echo', '$HOME;ls', "it's", 'ab cd'],
    ]);
    // What the form shows reads back as the same commands.
    const shown = f.look(repo).checks;
    assert.deepEqual(read(f.save(repo, { checks: shown }).config).checks.map((c: { command: string[] }) => c.command), commands);
    const awkward = ['ls', `both "and' here`, 'two  spaces', ''.padEnd(1, '"')];
    const file = read(done.config);
    writeFileSync(done.config, JSON.stringify({ ...file, checks: [{ name: 'a', command: awkward }] }));
    assert.deepEqual(read(f.save(repo, { checks: f.look(repo).checks }).config).checks, [{ name: 'a', command: awkward }]);
  });

  test('refuses a check whose program is not there, and says which', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r'), { 'tool.sh': '#!/bin/sh\n' });
    chmodSync(join(repo, 'tool.sh'), 0o755);
    git(repo, 'commit', '-q', '-am', 'executable');
    const done = f.save(repo, { checks: ['git status', '', './tool.sh', 'nosuchprogram --all'] });
    assert.equal(done.ok, false);
    assert.equal(done.check, 2);
    assert.match(done.why, /no program "nosuchprogram"/);
    assert.equal(existsSync(f.appData), false);
    assert.equal(f.save(repo, { checks: ['git status', './tool.sh'] }).ok, true);
  });

  test('a check script must be committed on the base branch; the open checkout does not count', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r'), { '.gitignore': 'node_modules/\n' });
    git(repo, 'checkout', '-q', '-b', 'work');
    put(repo, { 'check.sh': '#!/bin/sh\n' });
    chmodSync(join(repo, 'check.sh'), 0o755);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'check');
    put(repo, { 'later.sh': '#!/bin/sh\n', 'node_modules/.bin/x': '#!/bin/sh\n' });
    chmodSync(join(repo, 'later.sh'), 0o755);
    chmodSync(join(repo, 'node_modules/.bin/x'), 0o755);
    for (const [checks, baseBranch] of [[['./check.sh'], 'main'], [['./later.sh'], 'work']] as const) {
      const done = f.save(repo, { checks, baseBranch });
      assert.equal(done.ok, false);
      assert.equal(done.check, 0);
      assert.match(done.why, new RegExp(`must be .*committed on the branch "${baseBranch}"`));
    }
    git(repo, 'checkout', '-q', 'main');
    assert.equal(f.save(repo, { checks: ['./check.sh'], baseBranch: 'work' }).ok, true);
    assert.equal(f.save(repo, { checks: ['./node_modules/.bin/x'], checkFolders: ['node_modules'] }).ok, true);
    assert.equal(f.save(repo, { checks: ['./node_modules/.bin/x'], checkFolders: [] }).ok, false);

    const bare = join(f.root, 'bare.git');
    git(repo, 'clone', '-q', '--bare', repo, bare);
    assert.equal(f.save(bare, { checks: ['./check.sh'], baseBranch: 'work' }).ok, true);
    assert.equal(f.save(bare, { checks: ['./check.sh'], baseBranch: 'main' }).ok, false);
  });

  test('refuses in plain words and writes nothing', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r'));
    for (const [more, why] of [
      [{ checks: [] }, /at least one check/],
      [{ checks: ['  '] }, /at least one check/],
      [{ checks: ['say "x'] }, /quote is not closed/],
      [{ checks: ['say ""'] }, /empty part/],
      [{ checks: ['a b', 'a  b'] }, /listed twice/],
      [{ baseBranch: 'nope' }, /no branch/],
      [{ baseBranch: '--all' }, /no branch/],
      [{ protectedPaths: ['/etc'] }, /from the project's top folder/],
      [{ protectedPaths: ['../x'] }, /from the project's top folder/],
    ] as const) {
      const done = f.save(repo, more);
      assert.equal(done.ok, false, JSON.stringify(more));
      assert.match(done.why, why);
    }
    assert.equal(existsSync(f.appData), false);
  });

  test('keeps the limits and names the person set, and writes nothing else', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r'));
    const first = f.save(repo, { protectedPaths: ['docs/', ' ', 'src/a.ts'] });
    assert.deepEqual(read(first.config), {
      repoPath: repo, baseBranch: 'main', checks: [{ name: 'npm test', command: ['npm', 'test'] }],
      protectedPaths: ['docs/', 'src/a.ts'], checkFolders: [], maxAttempts: 3, maxActiveRuns: 2, stageTimeoutMs: 1_800_000,
    });
    writeFileSync(first.config, JSON.stringify({ ...read(first.config), maxAttempts: 7, checks: [{ name: 'ls', command: ['npm', 'test'] }] }));
    const before = readFileSync(first.config, 'utf8');
    f.look(repo);
    assert.equal(readFileSync(first.config, 'utf8'), before, 'looking changes nothing');
    f.save(repo, { checks: ['npm test', 'ls'] });
    assert.equal(read(first.config).maxAttempts, 7);
    assert.deepEqual(read(first.config).checks.map((c: { name: string }) => c.name), ['ls', 'ls (2)']);
    assert.deepEqual(readdirSync(dirname(first.config)).sort(), ['config.json', 'data']);
  });

  test('a setup that cannot be used is not opened as it is', (t) => {
    const f = factory(t);
    const repo = initRepo(join(f.root, 'r'));
    git(repo, 'branch', 'work');
    const done = f.save(repo, { baseBranch: 'work' });
    git(repo, 'branch', '-q', '-D', 'work');
    const gone = f.look(repo);
    assert.equal(gone.saved, null);
    assert.equal(gone.branch, 'main');
    assert.deepEqual(gone.checks, ['npm test']);
    assert.match(gone.note, /work/);
    writeFileSync(done.config, '{ half');
    const damaged = f.look(repo);
    assert.equal(damaged.saved, null);
    assert.match(damaged.note, /cannot be read/);
  });
});
