// SPEC.md, "Paperclip", installing it: with a small package list, a stand-in registry on 127.0.0.1 and the
// real npm; with a stand-in npm where npm has to misbehave.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Engine, PaperclipStatus } from '../src/contract.ts';
import { createConnections } from '../src/connections/connections.ts';
import { lock } from '../src/connections/shared-tools.ts';
import { createPaperclip } from '../src/paperclip/paperclip.ts';
import type { InstallerOptions } from '../src/paperclip/install.ts';
import { createServer } from '../src/server/server.ts';
import { openStore } from '../src/store/store.ts';
import { cleanup, eventually, makeConfig, node, processes, put, script, tempDir } from './helpers.ts';

const WAIT = 30_000;
const token = 'cd'.repeat(32);
const VERSION = '1.2.3';
/** A program that answers --version. */
const says = (version: string) => `#!/usr/bin/env node\nconsole.log(${JSON.stringify(version)});\n`;

interface Pack { name: string; files: Record<string, string>; json?: object }

/** A package list and the registry that holds its files. `spoil` serves other bytes than were locked. */
async function registry(t: TestContext, packs: Pack[], spoil = false) {
  const root = tempDir(t);
  const served = new Map<string, Buffer>();
  const locked: Record<string, object> = {
    '': { name: 'stand-in', version: '1.0.0', dependencies: { paperclipai: VERSION } },
  };
  packs.forEach(({ name, files, json }, i) => {
    const source = join(root, `source-${i}`);
    const manifest = { name, version: VERSION, ...json };
    put(source, { ...Object.fromEntries(Object.entries(files).map(([path, text]) => [`package/${path}`, text])), 'package/package.json': JSON.stringify(manifest) });
    execFileSync('tar', ['-czf', join(source, 'file.tgz'), '-C', source, 'package']);
    const bytes = readFileSync(join(source, 'file.tgz'));
    const path = `/${name}/-/${name.split('/').pop()}-${VERSION}.tgz`;
    served.set(path, spoil ? Buffer.concat([bytes, Buffer.from('x')]) : bytes);
    locked[`node_modules/${name}`] = {
      version: VERSION,
      resolved: `https://registry.npmjs.org${path}`,
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
      ...('bin' in manifest ? { bin: (manifest as { bin: object }).bin } : {}),
      ...(manifest.hasOwnProperty('scripts') ? { hasInstallScript: true } : {}),
    };
  });
  const dependencies = Object.fromEntries(packs.map(({ name }) => [name, VERSION]));
  locked[''] = { name: 'stand-in', version: '1.0.0', dependencies };
  const packageDir = join(root, 'package');
  put(packageDir, {
    'package.json': JSON.stringify({ name: 'stand-in', version: '1.0.0', dependencies }),
    'package-lock.json': JSON.stringify({ name: 'stand-in', version: '1.0.0', lockfileVersion: 3, requires: true, packages: locked }),
  });
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    asked.push(req.url!);
    const bytes = served.get(req.url!);
    res.writeHead(bytes ? 200 : 404).end(bytes);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  cleanup(t, () => { server.close(); server.closeAllConnections(); });
  return { packageDir, registry: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, asked,
    // So that npm does not wait long before it tries a bad file again.
    npmArgs: ['--fetch-retry-mintimeout=100', '--fetch-retry-maxtimeout=200'] };
}

const paperclipPack = (version = VERSION): Pack => ({ name: 'paperclipai', files: { 'cli.js': says(version) }, json: { bin: { paperclipai: 'cli.js' } } });
const libraries = (list: object[]): Pack => ({
  name: '@embedded-postgres/stand-in',
  files: { 'native/lib/libz.1.2.so': 'library', 'native/pg-symlinks.json': JSON.stringify(list) },
});
const short = { source: 'native/lib/libz.1.2.so', target: 'native/lib/libz.so' };

/** The desktop's variables, as the service on Linux has them. */
function desktop(t: TestContext): void {
  for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR']) {
    const before = process.env[name];
    process.env[name] = '/nowhere';
    cleanup(t, () => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
  }
}

/** A stand-in npm: notes how it was called, then does what `behave` says. */
function standInNpm(t: TestContext, behave: 'wait' | 'install' | 'fail') {
  const folder = tempDir(t);
  const seen = join(folder, 'seen.json');
  const path = script(join(folder, 'npm'), `#!${node}
const fs = require('node:fs'), path = require('node:path');
const app = process.cwd();
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), env: process.env, pid: process.pid }));
if (${JSON.stringify(behave)} === 'wait') setInterval(() => {}, 1000);
else if (${JSON.stringify(behave)} === 'fail') { console.log('npm error no network'); process.exitCode = 1; }
else {
  fs.mkdirSync(path.join(app, 'node_modules/.bin'), { recursive: true });
  fs.writeFileSync(path.join(app, 'node_modules/.bin/paperclipai'), ${JSON.stringify(says('2026.1221.0'))}, { mode: 0o755 });
}
`);
  const read = () => JSON.parse(readFileSync(seen, 'utf8')) as { args: string[]; env: Record<string, string>; pid: number };
  return { npm: path, seen, read };
}

/** The service's Paperclip behind the real server. */
async function connect(t: TestContext, installer: Omit<InstallerOptions, 'dataDir' | 'tools' | 'changed'> = {}, data = join(tempDir(t), 'data'), shared?: string, wsl?: boolean) {
  const store = openStore(':memory:');
  const engine = { subscribe: () => () => {}, unready: () => null } as unknown as Engine;
  const paperclip = createPaperclip({ dataDir: data, tools: shared, engine, store, installer, wsl });
  const connections = { subscribe: () => () => {} } as never;
  const server = createServer({ engine, store, config: makeConfig('/unused'), connections, paperclip, webDir: data, token });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanup(t, async () => { await paperclip.stop(); server.close(); server.closeAllConnections(); store.close(); });
  let changes = 0;
  paperclip.subscribe(() => changes++);
  const app = async (path: string, body: unknown = {}) => {
    const reply = await fetch(address + path, { method: body === null ? 'GET' : 'POST', body: body === null ? undefined : JSON.stringify(body), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
    return { status: reply.status, json: (await reply.json()) as PaperclipStatus & { error?: string } };
  };
  const tools = shared ?? join(data, 'tools');
  const folder = join(tools, 'paperclip');
  const done = () => eventually('the install ends', WAIT, () => !paperclip.status().install?.running);
  const install = async () => {
    const started = await app('/api/paperclip/install');
    assert.equal(started.status, 202, started.json.error);
    await done();
    return paperclip.status();
  };
  // The lock files stay.
  const inTools = () => (existsSync(tools) ? readdirSync(tools).filter((name) => !/\.(lock|installing)$/.test(name)).sort() : []);
  return { paperclip, app, data, tools, folder, done, install, inTools, address, changes: () => changes };
}

const fakeInstalled = (folder: string) => {
  script(join(folder, 'node_modules/.bin/paperclipai'), says(VERSION));
};

describe('installing Paperclip', { concurrency: 4 }, () => {
  test('exactly the listed files, from the registry, without their install scripts; then it is there', async (t) => {
    const marked: Pack = { name: 'scripted', files: { 'run.js': "require('node:fs').writeFileSync('ran', '')" }, json: { scripts: { postinstall: 'node run.js' } } };
    const r = await registry(t, [paperclipPack(), libraries([short]), marked]);
    const m = await connect(t, r);
    const before = m.paperclip.status();
    assert.equal(before.state, 'missing');
    assert.deepEqual(before.install, { version: VERSION, folder: m.folder, megabytes: 2900, running: false, error: null });
    const after = await m.install();
    assert.deepEqual([after.state, after.install, after.version], ['off', null, VERSION]);
    assert.equal(r.asked.length, 3);
    assert.ok(!existsSync(join(m.folder, 'node_modules/scripted/ran')), 'an install script ran');
    const link = join(m.folder, 'node_modules/@embedded-postgres/stand-in/native/lib/libz.so');
    assert.equal(readlinkSync(link), 'libz.1.2.so');
    assert.equal(readFileSync(link, 'utf8'), 'library');
    // Nothing of npm's own is kept, and nothing is left beside it.
    await eventually('only the program is left', WAIT, () => m.inTools().join() === 'paperclip');
    assert.deepEqual(readdirSync(m.folder).sort(), ['node_modules', 'package-lock.json', 'package.json']);
    assert.ok(m.changes() >= 2);
    assert.equal((await m.app('/api/paperclip/install')).status, 409);
  });

  test('a file that is not the locked one is refused, and nothing is put in place', async (t) => {
    const m = await connect(t, await registry(t, [paperclipPack()], true));
    const after = await m.install();
    assert.equal(after.state, 'missing');
    assert.match(after.install!.error!, /EINTEGRITY/);
    assert.match(after.install!.error!, /npm could not install Paperclip\.$/);
    assert.deepEqual(m.inTools(), []);
  });

  test('a program that does not answer with the pinned version is not put in place', async (t) => {
    const m = await connect(t, await registry(t, [paperclipPack('9.9.9')]));
    const after = await m.install();
    assert.equal(after.state, 'missing');
    assert.match(after.install!.error!, /installed but does not start/);
    assert.deepEqual(m.inTools(), []);
  });

  test('a library list that points outside its package stops the install', async (t) => {
    const m = await connect(t, await registry(t, [paperclipPack(), libraries([{ source: short.source, target: '../../../escaped' }])]));
    const after = await m.install();
    assert.match(after.install!.error!, /points outside its package/);
    assert.deepEqual(m.inTools(), []);
  });

  test("npm gets none of the user's settings or secrets, and settings files of its own", async (t) => {
    process.env.npm_config_registry = 'http://127.0.0.1:1/';
    process.env.npm_config_ignore_scripts = 'false';
    process.env.NPM_TOKEN = 'secret';
    cleanup(t, () => { delete process.env.npm_config_registry; delete process.env.npm_config_ignore_scripts; delete process.env.NPM_TOKEN; });
    // The service on Linux has the desktop's variables; npm must not.
    desktop(t);
    const fake = standInNpm(t, 'install');
    const m = await connect(t, { npm: fake.npm });
    assert.equal((await m.install()).state, 'off');
    const { args, env } = fake.read();
    delete env.__CF_USER_TEXT_ENCODING; // macOS adds it itself
    assert.deepEqual(Object.keys(env).sort(), ['DO_NOT_TRACK', 'HOME', 'LANG', 'PAPERCLIP_HOME', 'PAPERCLIP_TELEMETRY_DISABLED', 'PATH']);
    assert.equal(env.PATH, [dirname(node), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter));
    assert.ok(env.HOME!.startsWith(m.tools));
    assert.equal(args[0], 'ci');
    for (const needed of ['--ignore-scripts', '--registry=https://registry.npmjs.org/']) assert.ok(args.includes(needed), needed);
    const file = (name: string) => args.find((a) => a.startsWith(`--${name}=`))!.split('=')[1]!;
    for (const name of ['userconfig', 'globalconfig', 'cache']) assert.ok(file(name).startsWith(m.tools), name);
    assert.notEqual(file('userconfig'), file('globalconfig'));
  });

  test('too little room: refused with what is needed, and npm is not started', async (t) => {
    const fake = standInNpm(t, 'install');
    const m = await connect(t, { npm: fake.npm, freeBytes: () => 5.9e9 });
    const reply = await m.app('/api/paperclip/install');
    assert.deepEqual([reply.status, reply.json.error], [409, 'Installing Paperclip needs 6 GB of free disk space. Free now: 5.9 GB.']);
    assert.ok(!existsSync(fake.seen));
    assert.equal(m.paperclip.status().install!.running, false);
  });

  test('the answer comes before the work: another service is deleting leftovers', async (t) => {
    const m = await connect(t, { npm: standInNpm(t, 'install').npm });
    mkdirSync(m.tools, { recursive: true });
    const theirs = lock(join(m.tools, 'paperclip.installing'), 'alone')!;
    const started = await m.app('/api/paperclip/install');
    assert.deepEqual([started.status, started.json.install!.running], [202, true]);
    theirs();
    await m.done();
    assert.equal(m.paperclip.status().state, 'off');
  });

  test('too little room with leftovers there: accepted, and said after they are deleted', async (t) => {
    const fake = standInNpm(t, 'install');
    const m = await connect(t, { npm: fake.npm, freeBytes: () => 1e9 });
    put(m.tools, { 'paperclip.tmp-old/x': 'x' });
    assert.equal((await m.app('/api/paperclip/install')).status, 202);
    await m.done();
    assert.match(m.paperclip.status().install!.error!, /Free now: 1\.0 GB\.$/);
    assert.deepEqual(m.inTools(), []);
    assert.ok(!existsSync(fake.seen));
  });

  test('a tools folder that cannot be used: the service runs, and installing says why', async (t) => {
    const file = join(tempDir(t), 'a-file');
    put(dirname(file), { 'a-file': 'x' });
    const unusable = join(file, 'tools');
    const m = await connect(t, {}, undefined, unusable);
    assert.equal(m.paperclip.status().state, 'missing');
    const reply = await m.app('/api/paperclip/install');
    assert.equal(reply.status, 409);
    assert.ok(reply.json.error!.startsWith(`Paperclip cannot be installed into ${unusable}: `), reply.json.error);
    // Only made, not listed: listing would start the real tools of this computer.
    assert.doesNotThrow(() => createConnections({ dataDir: join(tempDir(t), 'data'), tools: unusable }));
  });

  test('a lock that cannot be opened while deleting does not end the service', async (t) => {
    const m = await connect(t);
    fakeInstalled(m.folder);
    mkdirSync(join(m.tools, 'paperclip.installing'));
    assert.equal((await m.app('/api/paperclip/remove')).status, 200);
    await new Promise((done) => setTimeout(done, 100));
    assert.equal(m.paperclip.status().state, 'missing');
  });

  test('an older Paperclip than the one we now install is said, not replaced', async (t) => {
    const m = await connect(t);
    fakeInstalled(m.folder);
    put(m.folder, { 'node_modules/paperclipai/package.json': `{"version":"${VERSION}"}` });
    const status = m.paperclip.status();
    assert.deepEqual([status.state, status.install, status.detail], ['off', null, 'Hyperfactory now comes with Paperclip 2026.1221.0. Remove and install it to update.']);
  });

  test('in the Windows Subsystem for Linux: not offered, and refused as switching on is', async (t) => {
    const fake = standInNpm(t, 'install');
    const m = await connect(t, { npm: fake.npm }, undefined, undefined, true);
    assert.equal(m.paperclip.status().install, null);
    for (const path of ['/api/paperclip/install', '/api/paperclip/on']) {
      const reply = await m.app(path);
      assert.deepEqual([reply.status, reply.json.error], [409, 'Paperclip does not work on Windows yet.']);
    }
    assert.ok(!existsSync(fake.seen));
    assert.deepEqual(m.inTools(), []);
  });

  test('one at a time; cancel ends npm and leaves nothing', async (t) => {
    const fake = standInNpm(t, 'wait');
    const m = await connect(t, { npm: fake.npm });
    assert.equal((await m.app('/api/paperclip/install/cancel')).status, 409);
    const started = await m.app('/api/paperclip/install');
    assert.deepEqual([started.status, started.json.install!.running], [202, true]);
    assert.equal((await m.app('/api/paperclip/install')).status, 409);
    assert.equal((await m.app('/api/paperclip/on')).status, 409);
    await eventually('npm runs', WAIT, () => existsSync(fake.seen));
    const { pid } = fake.read();
    assert.equal((await m.app('/api/paperclip/install/cancel')).status, 202);
    await m.done();
    assert.equal(m.paperclip.status().install!.error, null);
    assert.deepEqual(m.inTools(), []);
    assert.ok(!processes().some((p) => p.pid === pid));
  });

  test('npm that takes too long is ended', async (t) => {
    const m = await connect(t, { npm: standInNpm(t, 'wait').npm, timeoutMs: 1500 });
    const after = await m.install();
    assert.match(after.install!.error!, /^Installing took more than/);
    assert.deepEqual(m.inTools(), []);
  });

  test('a failure shows the end of what npm said, and leftovers of an earlier try are gone', async (t) => {
    const m = await connect(t, { npm: standInNpm(t, 'fail').npm });
    put(m.tools, { 'paperclip.tmp-old/app/half': 'x', 'codex/keep': 'x' });
    const after = await m.install();
    assert.match(after.install!.error!, /npm error no network/);
    assert.deepEqual(m.inTools(), ['codex']);
  });

  test('when the service stops, npm stops', async (t) => {
    const fake = standInNpm(t, 'wait');
    const m = await connect(t, { npm: fake.npm });
    assert.equal((await m.app('/api/paperclip/install')).status, 202);
    await eventually('npm runs', WAIT, () => existsSync(fake.seen));
    const { pid } = fake.read();
    await m.paperclip.stop();
    assert.ok(!processes().some((p) => p.pid === pid));
  });

  test('remove: the program folder only, and only when Paperclip is off', async (t) => {
    const data = join(tempDir(t), 'data');
    const m = await connect(t, {}, data);
    assert.equal((await m.app('/api/paperclip/remove')).status, 409);
    const fixture = pathToFileURL(join(import.meta.dirname, 'fixtures/fake-paperclip.ts')).href;
    script(join(m.folder, 'node_modules/.bin/paperclipai'), `#!/usr/bin/env node\nimport(${JSON.stringify(fixture)});\n`);
    put(data, { 'fake.json': '{}' });
    cleanup(t, () => { for (const p of processes()) if (p.command.includes(data) && p.pid !== process.pid) try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ } });
    m.paperclip.boot(m.address);
    assert.equal((await m.app('/api/paperclip/on')).status, 202);
    await eventually('Paperclip is on', WAIT, () => m.paperclip.status().state === 'on');
    put(data, { 'paperclip/instances/default/db/kept': 'x' });
    assert.equal((await m.app('/api/paperclip/remove')).status, 409);
    assert.ok(existsSync(m.folder));
    assert.equal((await m.app('/api/paperclip/off')).status, 202);
    await eventually('Paperclip is off', WAIT, () => m.paperclip.status().state === 'off');
    const removed = await m.app('/api/paperclip/remove');
    assert.deepEqual([removed.status, removed.json.state, removed.json.install?.running], [200, 'missing', false]);
    await eventually('deleted', WAIT, () => m.inTools().length === 0);
    assert.equal(readFileSync(join(data, 'paperclip/instances/default/db/kept'), 'utf8'), 'x');
    assert.ok(existsSync(join(data, 'paperclip.json')));
  });

  test('remove of a link: the link goes, what it points to stays', async (t) => {
    const m = await connect(t);
    const elsewhere = tempDir(t);
    fakeInstalled(elsewhere);
    mkdirSync(m.tools, { recursive: true });
    symlinkSync(elsewhere, m.folder);
    assert.equal((await m.app('/api/paperclip/remove')).status, 200);
    assert.throws(() => lstatSync(m.folder));
    assert.ok(existsSync(join(elsewhere, 'node_modules/.bin/paperclipai')));
  });

  test('remove answers at once and deletes afterwards; installing again works meanwhile', async (t) => {
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    const deleteFolder = async (path: string) => { await gate; rmSync(path, { recursive: true }); };
    let room = 100e9;
    const fake = standInNpm(t, 'install');
    const m = await connect(t, { npm: fake.npm, deleteFolder, freeBytes: () => room });
    fakeInstalled(m.folder);
    const removed = await m.app('/api/paperclip/remove');
    assert.deepEqual([removed.status, removed.json.state, removed.json.install?.running], [200, 'missing', false]);
    assert.match(m.inTools().join(), /^paperclip\.tmp-removed-[0-9a-f]+$/);
    // Room is counted as it is now, and it says why it may be short.
    room = 4e9;
    assert.match((await m.app('/api/paperclip/install')).json.error!, /Free now: 4\.0 GB\. The removed Paperclip is still being deleted: try again in a minute\.$/);
    room = 100e9;
    assert.equal((await m.install()).state, 'off');
    await eventually('the new one and the old one, still going', WAIT, () => m.inTools().length === 2);
    release();
    await eventually('the old one is gone', WAIT, () => m.inTools().join() === 'paperclip');
  });

  test('a deletion that was cut short is finished by the next install', async (t) => {
    const m = await connect(t, { npm: standInNpm(t, 'install').npm, deleteFolder: () => Promise.reject(new Error('cut short')) });
    fakeInstalled(m.folder);
    assert.equal((await m.app('/api/paperclip/remove')).status, 200);
    assert.equal(m.inTools().length, 1);
    await m.install();
    await eventually('only the program is left', WAIT, () => m.inTools().join() === 'paperclip');
  });

  test('two services, one folder: leftovers of a running install stay, and both installs succeed', async (t) => {
    const shared = join(tempDir(t), 'tools');
    const slow = standInNpm(t, 'wait');
    const a = await connect(t, { npm: slow.npm }, undefined, shared);
    const b = await connect(t, { npm: standInNpm(t, 'install').npm }, undefined, shared);
    assert.equal((await a.app('/api/paperclip/install')).status, 202);
    await eventually('npm runs', WAIT, () => existsSync(slow.seen));
    const running = a.inTools();
    assert.equal((await b.install()).state, 'off');
    const aIsThere = () => assert.ok(running.every((name) => a.inTools().includes(name)), "b deleted a's running install");
    aIsThere();
    // b deletes its own temporary folder after it has answered.
    const left = [...running, 'paperclip'].sort().join();
    await eventually("a's folder and the program are left", WAIT, () => a.inTools().join() === left);
    aIsThere();
    assert.equal(a.paperclip.status().state, 'off');
    await a.app('/api/paperclip/install/cancel');
    await eventually("a's folder is gone", WAIT, () => a.inTools().join() === 'paperclip');
    assert.equal(a.paperclip.status().install, null);
  });

  test('two services installing at once: the one that is second finds it there and succeeds', async (t) => {
    const shared = join(tempDir(t), 'tools');
    const r = await registry(t, [paperclipPack()]);
    const a = await connect(t, r, undefined, shared);
    const b = await connect(t, r, undefined, shared);
    const [first, second] = await Promise.all([a.install(), b.install()]);
    assert.deepEqual([first.state, first.install, second.state, second.install], ['off', null, 'off', null]);
    await eventually('only the program is left', WAIT, () => a.inTools().join() === 'paperclip');
  });

  test('remove refuses while another service runs Paperclip from that folder', async (t) => {
    const shared = join(tempDir(t), 'tools');
    const a = await connect(t, {}, undefined, shared);
    const b = await connect(t, {}, undefined, shared);
    const fixture = pathToFileURL(join(import.meta.dirname, 'fixtures/fake-paperclip.ts')).href;
    script(join(a.folder, 'node_modules/.bin/paperclipai'), `#!/usr/bin/env node\nimport(${JSON.stringify(fixture)});\n`);
    put(a.data, { 'fake.json': '{}' });
    cleanup(t, () => { for (const p of processes()) if (p.command.includes(shared) && p.pid !== process.pid) try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ } });
    a.paperclip.boot(a.address);
    assert.equal((await a.app('/api/paperclip/on')).status, 202);
    await eventually('Paperclip is on', WAIT, () => a.paperclip.status().state === 'on');
    // Its own data stays in its own project.
    assert.ok(existsSync(join(a.data, 'paperclip')) && !existsSync(join(b.data, 'paperclip')));
    const refused = await b.app('/api/paperclip/remove');
    assert.deepEqual([refused.status, refused.json.error], [409, 'Paperclip is running for another project: switch it off there first']);
    assert.ok(existsSync(a.folder));
    await a.app('/api/paperclip/off');
    await eventually('Paperclip is off', WAIT, () => a.paperclip.status().state === 'off');
    assert.equal((await b.app('/api/paperclip/remove')).status, 200);
  });

  test('a lock of a program that died is free again', async (t) => {
    const file = join(tempDir(t), 'x.lock');
    const module = pathToFileURL(join(import.meta.dirname, '../src/connections/shared-tools.ts')).href;
    const holder = spawn(node, ['--input-type=module', '-e', `import { lock } from ${JSON.stringify(module)}; lock(${JSON.stringify(file)}, 'shared'); console.log('held'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
    cleanup(t, () => holder.kill('SIGKILL'));
    await once(holder.stdout!, 'data');
    assert.equal(lock(file, 'alone'), null);
    lock(file, 'shared')!();
    holder.kill('SIGKILL');
    await once(holder, 'exit');
    const alone = lock(file, 'alone');
    assert.ok(alone);
    assert.equal(lock(file, 'shared'), null);
    alone!();
  });

  test('every new route needs the token and an empty body', async (t) => {
    const m = await connect(t);
    for (const route of ['install', 'install/cancel', 'remove']) {
      const reply = await fetch(`${m.address}/api/paperclip/${route}`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
      assert.equal(reply.status, 401, route);
      assert.equal((await m.app(`/api/paperclip/${route}`, { folder: '/' })).status, 400, route);
    }
  });
});

test('the package list the app installs from: pinned, and every file the registry\'s own with a checksum', () => {
  const folder = join(import.meta.dirname, '../src/paperclip/package');
  const manifest = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));
  const { packages } = JSON.parse(readFileSync(join(folder, 'package-lock.json'), 'utf8')) as { packages: Record<string, any> };
  assert.deepEqual(manifest.dependencies, { paperclipai: '2026.1221.0' });
  // zod 4.1.11 has a known high report; one package asks for exactly it (SPEC.md).
  assert.deepEqual(manifest.overrides, { '@vercel/cli-config': { zod: '4.6.7' } });
  assert.deepEqual(Object.keys(packages).filter((path) => path.endsWith('node_modules/zod') && packages[path].version !== '4.6.7'), []);
  assert.equal(packages['node_modules/paperclipai'].version, '2026.1221.0');
  for (const [path, entry] of Object.entries(packages)) {
    if (!path || (entry.inBundle && !entry.resolved)) continue; // carried inside another's file: scripts/deps-check.ts reads it
    assert.match(entry.resolved ?? '', /^https:\/\/registry\.npmjs\.org\/.+\.tgz$/, path);
    assert.match(entry.integrity ?? '', /^sha512-/, path);
  }
  for (const platform of ['darwin-arm64', 'linux-x64', 'linux-arm64']) assert.ok(packages[`node_modules/@embedded-postgres/${platform}`], platform);
});
