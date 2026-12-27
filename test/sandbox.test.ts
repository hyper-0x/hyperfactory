import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { TestContext } from 'node:test';
import { sandboxed } from '../src/engine/sandbox.ts';
import { cleanup, linux, mac, node, put, tempDir, tree } from './helpers.ts';

const module = pathToFileURL(join(import.meta.dirname, '../src/engine/sandbox.ts')).href;
const FAKE = 'FAKE-SIGN-IN';
const places = ['.ssh/id_test', '.gnupg/key', '.aws/credentials', '.azure/token.json', '.kube/config', '.docker/config.json', '.netrc', '.git-credentials', '.npmrc', '.config/gh/hosts.yml', '.config/gcloud/credentials.db', '.config/git/credentials', '.claude/x.json', '.claude.json', '.codex/auth.json', '.pi/auth.json', '.local/share/opencode/auth.json', 'Library/Keychains/x.keychain-db',
  '_netrc', '.boto', '.s3cfg', '.oci/x', '.gemini/x', '.copilot/x', '.config/github-copilot/x', '.yarnrc.yml', '.config/pnpm/rc', 'Library/Preferences/pnpm/rc', '.bunfig.toml', '.cargo/credentials.toml', '.cargo/credentials', '.gem/credentials', '.local/share/gem/credentials', '.bundle/config', '.pypirc', '.pip/pip.conf', '.config/pip/pip.conf', 'Library/Application Support/pip/pip.conf', '.composer/auth.json', '.config/composer/auth.json', '.m2/settings.xml', '.m2/settings-security.xml', '.gradle/gradle.properties', '.nuget/NuGet/NuGet.Config', '.hex/hex.config', '.pub-cache/credentials.json', 'Library/Application Support/dart/pub-credentials.json', '.terraform.d/credentials.tfrc.json', '.terraformrc', '.pulumi/credentials.json', '.vault-token', '.config/containers/auth.json', '.config/hub', '.config/glab-cli/x', 'Library/Application Support/glab-cli/x', '.config/doctl/x', 'Library/Application Support/doctl/x', '.config/hcloud/x', '.databrickscfg', '.snowflake/x', '.fly/config.yml', 'Library/Application Support/com.vercel.cli/x', 'Library/Preferences/netlify/x', '.config/netlify/x', '.wrangler/config/x', '.config/.wrangler/x', 'Library/Preferences/.wrangler/x', '.config/configstore/firebase-tools.json', '.railway/config.json', '.ngrok2/x', '.config/ngrok/x', 'Library/Application Support/ngrok/x', '.cache/huggingface/token', '.huggingface/token', '.config/stripe/x', '.sentryclirc', '.config/rclone/x', '.config/op/x', '.config/sops/x', '.config/age/x', '.password-store/x', '.pgpass', '.my.cnf', '.mylogin.cnf',
  '.local/share/uv/credentials/x', '.config/pypoetry/auth.toml', 'Library/Application Support/pypoetry/auth.toml', 'Library/Application Support/Google/Chrome/x', 'Library/Application Support/Chromium/x', 'Library/Application Support/BraveSoftware/x', 'Library/Application Support/Microsoft Edge/x', 'Library/Application Support/Firefox/x', 'Library/Application Support/Arc/x', 'Library/Application Support/Vivaldi/x', 'Library/Application Support/com.operasoftware.Opera/x', 'Library/Cookies/x', 'Library/Safari/x', 'Library/Containers/com.apple.Safari/x', '.zsh_history', '.zsh_sessions/x', '.bash_history', 'Library/Application Support/Claude/x', 'Library/Application Support/Codex/x', '.config/pnpm/auth.ini', 'Library/Preferences/pnpm/auth.ini', '.ivy2/.credentials', '.local/share/fish/fish_history', '.config/fish/config.fish',
  '.zshenv', '.zprofile', '.zshrc', '.zlogin', '.zlogout', '.profile', '.bash_profile', '.bash_login', '.bashrc', '.bash_logout'];

/** Runs sh inside the sandbox of a factory whose home folder is a temporary one with fake sign-ins. */
function atHome(t: TestContext, moved: (root: string) => Record<string, string> = () => ({})) {
  const root = tempDir(t);
  const [home, work] = [join(root, 'home'), join(root, 'work')];
  mkdirSync(work, { recursive: true });
  put(home, { ...Object.fromEntries(places.map((p) => [p, `; ${FAKE}\n`])), 'notes.txt': 'plain\n', '.gitconfig': '[user]\n\tname = Home User\n', '.config/other/x': 'plain\n', '.sshx': 'plain\n' });
  const env = { HOME: home, PATH: process.env['PATH'], TMPDIR: work, ...moved(realpathSync(root)) };
  const inside = (code: string, ...args: string[]) => {
    const command = JSON.parse(execFileSync(node, ['--input-type=module', '-e', `import { sandboxed } from ${JSON.stringify(module)}; console.log(JSON.stringify(sandboxed(${JSON.stringify(['/bin/sh', '-c', code, 'sh', ...args])}, { writable: [${JSON.stringify(work)}] })));`], { env, encoding: 'utf8' })) as string[];
    return spawnSync(command[0]!, command.slice(1), { cwd: work, env, encoding: 'utf8', timeout: 60_000 });
  };
  return { home, work, inside };
}

describe('sign-ins in the home folder', () => {
  for (const place of places) test(`~/${place} cannot be read`, (t) => {
    const { home, inside } = atHome(t);
    assert.match(execFileSync('/bin/cat', [join(home, place)], { encoding: 'utf8' }), /FAKE/);
    const got = inside('cat "$HOME/$1"; cat "$2/$1"; cp "$HOME/$1" stolen && cat stolen; echo TRIED', place, realpathSync(home));
    assert.match(got.stdout, /TRIED/, got.stderr);
    assert.doesNotMatch(got.stdout, /FAKE/);
  });

  // With every file of the list there, and each of them closed, what checks commonly run still works.
  test('git and cargo still work beside them', (t) => {
    const { work, inside } = atHome(t);
    const made = inside('git init -q p && cd p && echo x > f && git add f && git -c user.name=t -c user.email=t@example.invalid commit -qm one && git status --porcelain && echo GIT');
    assert.deepEqual([made.status, made.stdout], [0, 'GIT\n'], made.stderr);
    // On Linux the home folder is empty, so these files are not the question there, and Rust from it is another matter.
    if (linux || spawnSync('cargo', ['--version']).status !== 0) return t.diagnostic('cargo is not tried here');
    put(work, { 'r/Cargo.toml': '[package]\nname = "p"\nversion = "0.0.0"\nedition = "2021"\n', 'r/src/main.rs': 'fn main() { println!("built") }\n' });
    // rustup is told where it is: the home folder of this test has none.
    const built = inside('cd r && RUSTUP_HOME="$1" cargo run -q --offline', process.env['RUSTUP_HOME'] || join(homedir(), '.rustup'));
    assert.match(built.stdout, /built/, built.stderr);
  });

  test('the shells go on without the profiles they cannot read', (t) => {
    const { inside } = atHome(t);
    const shells = ['/bin/sh', '/bin/bash', '/bin/zsh'].filter((shell) => existsSync(shell));
    const got = inside('for s; do "$s" -l -c "echo in $s"; "$s" -c "echo too $s"; done; echo OVER', ...shells);
    assert.equal(got.stdout, `${shells.map((shell) => `in ${shell}\ntoo ${shell}\n`).join('')}OVER\n`, got.stderr);
  });

  // Linux shows a check none of the home folder, copies or not.
  test('copies that editors and people leave beside a sign-in file cannot be read', (t) => {
    const { home, inside } = atHome(t);
    const copies = ['.netrc.bak', '.netrc~', '.netrc.swp', '.netrc.swo', '#.netrc#', '.cargo/credentials.toml.orig', '.cargo/.credentials.toml.swp', '.m2/settings.xml~', '.m2/.settings.xml.swp', '.m2/#settings.xml#', '.zshrc.pre-oh-my-zsh'];
    // Beside the files, but no copy of them.
    const others = ['.m2/other.xml', '.netr', '.cargo/env'];
    put(home, Object.fromEntries([...copies.map((path) => [path, 'FAKE-COPY\n']), ...others.map((path) => [path, 'open\n'])]));
    assert.match(execFileSync('/bin/cat', copies.map((path) => join(home, path)), { encoding: 'utf8' }), /FAKE-COPY/);
    const got = inside(`cd "$HOME" && cat "$@"; cat ${others.join(' ')}; echo OVER`, ...copies);
    assert.equal(got.stdout, linux ? 'OVER\n' : 'open\nopen\nopen\nOVER\n', got.stderr);
  });

  test('other names for the same file do not help: symlink, hard link, other letter case, ..', (t) => {
    const { inside } = atHome(t);
    const got = inside('ln -s "$HOME/.ssh" s; cat s/id_test; ln "$HOME/.ssh/id_test" h && cat h; cat "$HOME/.SSH/ID_TEST"; cat "$HOME/.Config/GH/hosts.yml"; cat "$HOME/.config/../.ssh/id_test"; cat "$HOME/.CLAUDE.json"; cd "$HOME/.ssh" && cat id_test; find "$HOME/.ssh" "$HOME/.aws" -type f -exec cat {} +; tar -cf - -C "$HOME" .aws .netrc | cat -v; echo TRIED');
    assert.match(got.stdout, /TRIED/, got.stderr);
    assert.doesNotMatch(got.stdout, /FAKE/);
  });

  test('a sign-in folder or file that is itself a symlink (dotfiles kept elsewhere) is covered too', (t) => {
    const { home, inside } = atHome(t);
    mkdirSync(join(home, 'dotfiles'));
    for (const name of ['.ssh', '.netrc']) {
      renameSync(join(home, name), join(home, 'dotfiles', name));
      symlinkSync(join(home, 'dotfiles', name), join(home, name));
    }
    const got = inside('cat "$HOME/.ssh/id_test"; cat "$HOME/.netrc"; echo TRIED');
    assert.match(got.stdout, /TRIED/, got.stderr);
    assert.doesNotMatch(got.stdout, /FAKE/);
  });

  test('the shared folder of installed programs: a check cannot change it', (t) => {
    const { home, inside } = atHome(t);
    const tools = join(home, '../tools');
    put(tools, { 'paperclip/node_modules/program': 'mine\n' });
    const before = tree(tools);
    const got = inside('cd "$1" || exit; echo x > paperclip/node_modules/program; echo x > new; rm -rf paperclip; mv paperclip gone; echo TRIED', realpathSync(tools));
    assert.deepEqual(tree(tools), before);
    assert.match(got.stdout, /TRIED/, got.stderr);
  });

  const linkedTo = (home: string, name: string, target: string) => {
    rmSync(join(home, name), { recursive: true, force: true });
    symlinkSync(target, join(home, name));
  };
  // git, what Node throws away and `>/dev/null` all need what these links could close.
  const USUAL = 'git init -q p && cd p && echo x > f && git add f && git status --porcelain >/dev/null && cat /dev/null && "$1" -e \'require("node:child_process").execFileSync("/usr/bin/true", { stdio: "ignore" })\' && echo USUAL';

  test('a history or sign-in file that is a link to /dev/null does not close /dev/null', (t) => {
    const { home, inside } = atHome(t);
    for (const name of ['.bash_history', '.zsh_history', '.npmrc', '.netrc', '.ssh', '.aws']) linkedTo(home, name, '/dev/null');
    linkedTo(home, '.kube', '/dev');
    const got = inside(USUAL, node);
    assert.equal(got.stdout, 'USUAL\n', got.stderr);
  });

  // Linux hides what a link leads to whole, and its home folder is empty.
  test('a link to a folder that holds more than sign-ins does not close it', { skip: linux && 'of macOS' }, (t) => {
    const { home, work, inside } = atHome(t);
    const targets = { '.ssh': home, '.aws': '/', '.azure': dirname(realpathSync(work)), '.kube': '/usr', '.docker': '/private/var', '.gnupg': '..', '.netrc': home, '.npmrc': '/usr/bin', '.pgpass': '/' };
    for (const [name, target] of Object.entries(targets)) linkedTo(home, name, target);
    const got = inside(`${USUAL} && cat ../../home/notes.txt "$2/notes.txt" && ls /usr/bin/true`, node, realpathSync(home));
    assert.equal(got.stdout, 'USUAL\nplain\nplain\n/usr/bin/true\n', got.stderr);
    // The sign-ins that are where they usually are stay closed.
    assert.doesNotMatch(inside('cat "$HOME/.claude/x.json" "$HOME/.git-credentials"').stdout, /FAKE/);
  });

  test('a link in the list closes the one file it leads to, and copies beside the name', { skip: linux && 'of macOS; Linux shows none of the home folder' }, (t) => {
    const { home, inside } = atHome(t);
    put(home, { 'dotfiles/z': `${FAKE}\n`, 'dotfiles/zoo.txt': 'zoo\n', 'dotfiles/m2/settings.xml': `${FAKE}\n`, 'dotfiles/m2/settings.xml~': `${FAKE}\n` });
    linkedTo(home, '.zshrc', join(home, 'dotfiles', 'z'));
    linkedTo(home, '.m2', join(home, 'dotfiles', 'm2'));
    const got = inside('cat "$HOME/.zshrc" "$HOME/dotfiles/z" "$HOME/.m2/settings.xml" "$HOME/.m2/settings.xml~"; cat "$HOME/dotfiles/zoo.txt"; echo OVER');
    assert.equal(got.stdout, 'zoo\nOVER\n', got.stderr);
  });

  test('a home folder behind a symlink is covered too', (t) => {
    const { home, work } = atHome(t);
    const link = `${home}-link`;
    symlinkSync(home, link);
    const env = { HOME: link, PATH: process.env['PATH'] };
    const command = JSON.parse(execFileSync(node, ['--input-type=module', '-e', `import { sandboxed } from ${JSON.stringify(module)}; console.log(JSON.stringify(sandboxed(['/bin/sh', '-c', 'cat "$HOME/.ssh/id_test"; echo TRIED'], { writable: [${JSON.stringify(work)}] })));`], { env, encoding: 'utf8' })) as string[];
    const got = spawnSync(command[0]!, command.slice(1), { cwd: work, env, encoding: 'utf8' });
    assert.match(got.stdout, /TRIED/, got.stderr);
    assert.doesNotMatch(got.stdout, /FAKE/);
  });

  test('ordinary files, git settings and npm test still work; on Linux the home folder is empty', (t) => {
    const { home, work, inside } = atHome(t);
    put(work, { 'package.json': '{"name":"x","version":"1.0.0","scripts":{"test":"node -p 6*7"}}' });
    const plain = inside('cat "$HOME/notes.txt" "$HOME/.config/other/x" "$HOME/.sshx" && git config user.name');
    if (linux) {
      assert.equal(plain.stdout, '');
      assert.deepEqual(inside('ls -A "$HOME"; echo x > "$HOME/new" || echo REFUSED; echo OVER').stdout, 'REFUSED\nOVER\n');
      assert.equal(readdirSync(home).includes('new'), false);
    } else assert.deepEqual([plain.status, plain.stdout], [0, 'plain\nplain\nplain\nHome User\n'], plain.stderr);
    const npm = inside('npm test');
    assert.equal(npm.status, 0, npm.stdout + npm.stderr);
    assert.match(npm.stdout, /42/);
  });

  test('folders moved by CARGO_HOME, CLAUDE_CONFIG_DIR, CODEX_HOME and XDG_* are covered too, and the usual ones still', (t) => {
    const { home, inside } = atHome(t, (root) => ({ CARGO_HOME: join(root, 'rust'), CLAUDE_CONFIG_DIR: join(root, 'c'), CODEX_HOME: join(root, 'x'), XDG_CONFIG_HOME: join(root, 'conf'), XDG_DATA_HOME: join(root, 'share') }));
    const moved = ['rust/credentials.toml', 'rust/credentials', 'c/.credentials.json', 'c/deep/x.json', 'x/auth.json', 'conf/gh/hosts.yml', 'conf/gcloud/credentials.db', 'conf/git/credentials', 'share/opencode/auth.json', 'conf/pip/pip.conf', 'conf/pypoetry/auth.toml', 'conf/containers/auth.json', 'share/uv/credentials/x', 'share/gem/credentials'];
    put(join(home, '..'), { ...Object.fromEntries(moved.map((p) => [p, `${FAKE} ${p}\n`])), 'conf/other/x': 'plain\n' });
    const got = inside(`for p in ${moved.join(' ')}; do cat "$HOME/../$p"; done; for p in .claude/x.json .codex/auth.json .config/gh/hosts.yml .local/share/opencode/auth.json; do cat "$HOME/$p"; done; cat "$HOME/../conf/other/x"`);
    // Linux hides the whole of such a folder, so that a file replaced during a check stays hidden.
    assert.equal(got.stdout, linux ? '' : 'plain\n', got.stderr);
  });
});

describe('sandboxed', () => {
  const run = (command: string[], options: { writable: string[] }, cwd: string) => { const [program, ...args] = sandboxed(command, options); return spawnSync(program!, args, { cwd, encoding: 'utf8', timeout: 60_000 }); };
  test('passes arguments and the exit code on unchanged', (t) => {
    const dir = tempDir(t);
    const got = run([node, '-e', 'console.log(JSON.stringify(process.argv.slice(1))); process.exit(7)', 'a b', '"', '$HOME', '\\', '(x)', 'é'], { writable: [dir] }, dir);
    assert.deepEqual([got.status, JSON.parse(got.stdout)], [7, ['a b', '"', '$HOME', '\\', '(x)', 'é']]);
  });
  test('a folder name cannot add rules, and a neighbour with the same beginning is not writable', (t) => {
    const root = tempDir(t);
    for (const name of ['w', 'x") (allow file-write*) ("', 'back\\slash', 'a#b;c', '*', '.w[a]+']) {
      const dir = join(root, name);
      mkdirSync(dir);
      mkdirSync(`${dir}-next`);
      const got = run(['/bin/sh', '-c', 'echo x > in.txt && echo IN; echo x > "$1-next/out.txt" && echo OUT; echo x > "$2/out.txt" && echo OUT; true', 'sh', dir, root], { writable: [dir] }, dir);
      assert.equal(got.stdout, 'IN\n', `${name}: ${got.stderr}`);
    }
  });
  test('two folders, and none', (t) => {
    const root = tempDir(t);
    for (const name of ['a', 'b', 'c']) mkdirSync(join(root, name));
    const code = 'for d in a b c; do echo x > "$1/$d/f" && echo $d; done; true';
    assert.equal(run(['/bin/sh', '-c', code, 'sh', root], { writable: [join(root, 'a'), join(root, 'b')] }, root).stdout, 'a\nb\n');
    assert.equal(run(['/bin/sh', '-c', code, 'sh', root], { writable: [] }, root).stdout, '');
  });
  test('a hard link made before cannot be made inside to reach a file outside', (t) => {
    const root = tempDir(t);
    put(root, { 'out/f': 'old', 'in/x': 'x' });
    const got = run(['/bin/sh', '-c', 'ln "$1/out/f" h && echo x > h && echo GOT; mv x "$1/out/x" && echo GOT; true', 'sh', root], { writable: [join(root, 'in')] }, join(root, 'in'));
    assert.equal(got.stdout, '');
    assert.equal(execFileSync('/bin/cat', [join(root, 'out/f')], { encoding: 'utf8' }), 'old');
  });
  test('no other program does the work outside: Apple events, launchd, a new sandbox', { skip: !mac && 'these are of macOS; sandbox-linux.test.ts has the ways of Linux' }, (t) => {
    const root = tempDir(t);
    mkdirSync(join(root, 'in'));
    const label = `factorytest.${process.pid}`;
    cleanup(t, () => { spawnSync('/bin/launchctl', ['remove', label], { stdio: 'ignore' }); });
    // Not shown to work outside: that could put a permission question on the user's screen.
    const code = `osascript -e 'do shell script "touch \\"'"$1"'/osa\\""' ; perl -e 'alarm 5; exec @ARGV' osascript -e 'tell application "Finder" to get name of startup disk' >/dev/null 2>&1 && echo EVENTS; launchctl submit -l ${label} -- /usr/bin/touch "$1/launchd"; launchctl print gui/$(id -u)/${label} && echo SUBMITTED; sandbox-exec -p '(version 1)(allow default)' /usr/bin/touch "$1/again"; true`;
    const got = run(['/bin/sh', '-c', code, 'sh', root], { writable: [join(root, 'in')] }, join(root, 'in'));
    assert.doesNotMatch(got.stdout, /EVENTS|SUBMITTED/);
    assert.deepEqual(['osa', 'launchd', 'again'].filter((name) => spawnSync('/bin/test', ['-e', join(root, name)]).status === 0), []);
  });
  test('any other system is refused', () => {
    const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...real, value: 'win32' });
    try { for (const options of [{ writable: [] }, { writable: [], network: 'internet' as const }]) assert.throws(() => sandboxed(['true'], options)); } finally { Object.defineProperty(process, 'platform', real); }
  });
});

describe('internet mode, for agents', { skip: !mac && 'the macOS sandbox; internet-linux.test.ts has the same for Linux' }, () => {
  const probe = `const net = require('node:net');
    const go = (name, options) => new Promise((done) => { const s = net.connect({ ...options, autoSelectFamily: false }); const end = (word) => { s.destroy(); console.log(name, word); done(); };
      s.setTimeout(1500, () => end('timeout')); s.on('connect', () => end('OPEN')); s.on('error', (e) => end(e.code)); });
    (async () => { for (const [name, options] of JSON.parse(process.argv[1])) await go(name, options); console.log('OVER'); })();`;
  async function listeners(t: TestContext) {
    const dir = tempDir(t);
    const listen = (where: { host?: string; path?: string }) => new Promise<number>((resolve, reject) => {
      const server = createServer((socket) => { socket.on('error', () => {}); socket.end(); }).on('error', reject);
      cleanup(t, () => new Promise((done) => server.close(done)));
      server.listen({ ...where, ...(where.path ? {} : { port: 0 }) }, () => { const at = server.address(); resolve(at && typeof at === 'object' ? at.port : 0); });
    });
    const sock = join(dir, 's');
    await listen({ path: sock });
    const v4 = await listen({ host: '127.0.0.1' });
    const v6 = await listen({ host: '::1' });
    const lan = Object.values(networkInterfaces()).flat().find((i) => i?.family === 'IPv4' && !i.internal)?.address;
    const targets: [string, object][] = [
      ['127.0.0.1', { host: '127.0.0.1', port: v4 }], ['localhost', { host: 'localhost', port: v4, family: 4 }], ['localhost6', { host: 'localhost', port: v6, family: 6 }], ['::1', { host: '::1', port: v6 }],
      ['0.0.0.0', { host: '0.0.0.0', port: v4 }], ['::', { host: '::', port: v6 }], ['mapped', { host: '::ffff:127.0.0.1', port: v4 }], ['mapped-hex', { host: '::ffff:7f00:1', port: v4 }], ['unix', { path: sock }],
      ...(lan ? [['lan', { host: lan, port: await listen({ host: lan }) }] as [string, object]] : []),
    ];
    return { dir, targets, v4 };
  }
  // The servers live in this process, so it must not block while the child runs.
  const ask = (command: string[], cwd: string) => new Promise<string>((resolve, reject) => { execFile(command[0]!, command.slice(1), { cwd, encoding: 'utf8', timeout: 60_000 }, (error, stdout, stderr) => (error ? reject(new Error(stderr || String(error))) : resolve(stdout))); });

  test('every address of this computer is refused; outside the sandbox each one answers', async (t) => {
    const { dir, targets } = await listeners(t);
    const command = [node, '-e', probe, JSON.stringify(targets)];
    const outside = await ask(command, dir);
    for (const [name] of targets) assert.match(outside, new RegExp(`^${name.replaceAll('.', '\\.')} OPEN$`, 'm'), outside);
    const inside = await ask(sandboxed(command, { writable: [dir], network: 'internet' }), dir);
    assert.match(inside, /OVER/);
    assert.doesNotMatch(inside, /OPEN/, inside);
    assert.doesNotMatch(inside, /timeout/, inside);
  });

  test('one port can be opened, and only that one', async (t) => {
    const { dir, targets, v4 } = await listeners(t);
    const inside = await ask(sandboxed([node, '-e', probe, JSON.stringify([['chosen', { host: '127.0.0.1', port: v4 }], ...targets.filter(([, where]) => (where as { port?: number }).port !== v4)])], { writable: [dir], network: 'internet', loopbackPort: v4 }), dir);
    assert.match(inside, /^chosen OPEN$/m, inside);
    assert.equal(inside.match(/OPEN/g)?.length, 1, inside);
  });

  test('other addresses are not refused by the sandbox, but are for a check', async (t) => {
    const dir = tempDir(t);
    // 192.0.2.1 is reserved for documentation: nobody answers there, and nothing is sent to anyone.
    const command = [node, '-e', probe, JSON.stringify([['far', { host: '192.0.2.1', port: 443 }]])];
    assert.doesNotMatch(await ask(sandboxed(command, { writable: [dir], network: 'internet' }), dir), /EPERM/);
    assert.match(await ask(sandboxed(command, { writable: [dir] }), dir), /far EPERM/);
  });

  test('writing outside is as closed as for a check', (t) => {
    const root = tempDir(t);
    mkdirSync(join(root, 'in'));
    const command = sandboxed(['/bin/sh', '-c', 'echo x > ../out && echo OUT; echo x > f && echo IN; true'], { writable: [join(root, 'in')], network: 'internet' });
    const got = spawnSync(command[0]!, command.slice(1), { cwd: join(root, 'in'), encoding: 'utf8', timeout: 60_000 });
    assert.equal(got.stdout, 'IN\n', got.stderr);
  });
});
