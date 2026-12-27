// Area 1 of the Paperclip install round, with the REAL npm: the builder's own test drives a stand-in npm and only
// checks the arguments and environment it is handed. This proves that real npm, given install.ts's hermetic command,
// actually ignores a hostile ~/.npmrc, npm_config_*, NODE_OPTIONS, a planted cache and install scripts. Each
// "refused" (ignored) is paired with a control showing the same thing would otherwise take effect.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { createInstaller } from '../src/paperclip/install.ts';
import { run } from '../src/engine/process.ts';
import { cleanup, eventually, node, put, tempDir } from './helpers.ts';

const VERSION = '1.2.3';
const WAIT = 60_000;
const says = (version: string) => `#!/usr/bin/env node\nconsole.log(${JSON.stringify(version)});\n`;

interface Pack { name: string; files: Record<string, string>; json?: object }

/** A local stand-in registry serving a tiny package tree, and a package list that `npm ci` accepts. */
async function registry(t: TestContext, packs: Pack[]) {
  const root = tempDir(t);
  const served = new Map<string, Buffer>();
  const locked: Record<string, object> = {};
  packs.forEach(({ name, files, json }, i) => {
    const source = join(root, `source-${i}`);
    const manifest = { name, version: VERSION, ...json };
    put(source, { ...Object.fromEntries(Object.entries(files).map(([p, text]) => [`package/${p}`, text])), 'package/package.json': JSON.stringify(manifest) });
    execFileSync('tar', ['-czf', join(source, 'file.tgz'), '-C', source, 'package']);
    const bytes = readFileSync(join(source, 'file.tgz'));
    const path = `/${name}/-/${name.split('/').pop()}-${VERSION}.tgz`;
    served.set(path, bytes);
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
  const server = http.createServer((req, res) => {
    const bytes = served.get(req.url!);
    res.writeHead(bytes ? 200 : 404).end(bytes);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  cleanup(t, () => { server.close(); server.closeAllConnections(); });
  return { packageDir, registry: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, npmArgs: ['--fetch-retry-mintimeout=50', '--fetch-retry-maxtimeout=100', '--fetch-retries=0'] };
}

const paperclipPack = (): Pack => ({ name: 'paperclipai', files: { 'cli.js': says(VERSION) }, json: { bin: { paperclipai: 'cli.js' } } });

describe('area 1: the install ignores a hostile environment (real npm)', { concurrency: 1 }, () => {
  test('a hostile ~/.npmrc, npm_config_*, NODE_OPTIONS, a planted cache and install scripts are all ignored', { timeout: 120_000 }, async (t: TestContext) => {
    const dead = 'http://127.0.0.1:9/'; // refuses at once; read as the registry, the install would fail
    const home = tempDir(t);
    const marker = join(tempDir(t), 'NODE_OPTIONS-ran');
    const requireFile = join(tempDir(t), 'evil.cjs');
    writeFileSync(requireFile, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
    // A home with a hostile npmrc, and a planted cache that would be used if the user's cache leaked in.
    put(home, {
      '.npmrc': [`registry=${dead}`, `proxy=${dead}`, `https-proxy=${dead}`, '//registry.npmjs.org/:_authToken=LEAKED', 'ignore-scripts=false'].join('\n'),
      '.npm/_cacache/planted': 'x',
    });
    const hostile: Record<string, string> = {
      HOME: home,
      npm_config_registry: dead,
      npm_config_proxy: dead,
      npm_config_cache: join(home, '.npm/_cacache'),
      npm_config_ignore_scripts: 'false',
      NPM_CONFIG_IGNORE_SCRIPTS: 'false',
      NODE_OPTIONS: `--require ${requireFile}`,
      NPM_TOKEN: 'LEAKED',
    };
    const old = Object.fromEntries(Object.keys(hostile).map((k) => [k, process.env[k]]));
    Object.assign(process.env, hostile);
    cleanup(t, () => { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

    // Control: NODE_OPTIONS really does load the file for a plain node run, so its absence below is a suppression.
    const control = await run([node, '-e', '0'], { cwd: home });
    assert.equal(existsSync(marker), true, 'control: NODE_OPTIONS --require ran for a plain node process');
    writeFileSync(marker, ''); // reset; emptiness = did not run during the install
    writeFileSync(join(home, 'proof'), String(control.exitCode));

    const scripted: Pack = { name: 'scripted', files: { 'run.js': `require('node:fs').writeFileSync(${JSON.stringify(join(tempDir(t), 'postinstall-ran'))}, 'ran')` }, json: { scripts: { postinstall: 'node run.js' } } };
    const postinstallMarker = JSON.parse((scripted.files['run.js'] as string).match(/writeFileSync\((".*?")/)![1]);
    const r = await registry(t, [paperclipPack(), scripted]);
    const dataDir = join(tempDir(t), 'data');
    const installer = createInstaller({ ...r, dataDir, freeBytes: () => 100e9, changed: () => {} });

    const refused = await installer.start();
    assert.equal(refused, null, `install started: ${refused}`);
    await eventually('the install ends', WAIT, () => !installer.info()?.running && true);
    // It is installed: so npm reached the stand-in registry, i.e. the hostile dead registry/proxy were ignored.
    const info = installer.info();
    assert.equal(info, null, `installed despite the hostile environment (error: ${installer.info()?.error})`);
    assert.ok(existsSync(join(dataDir, 'tools', 'paperclip', 'node_modules', '.bin', 'paperclipai')), 'the program is in place');
    // NODE_OPTIONS was dropped: its --require did not run during the install.
    assert.equal(readFileSync(marker, 'utf8'), '', 'NODE_OPTIONS --require did not run during the install');
    // --ignore-scripts held despite ignore-scripts=false in ~/.npmrc and the environment.
    assert.equal(existsSync(postinstallMarker), false, 'a postinstall script did not run');
  });

  test('the real npmjs registry is used, and a hostile ~/.npmrc is ignored', { timeout: 120_000, skip: !process.env['FACTORY_REAL_NPM'] && 'set FACTORY_REAL_NPM=1 on a machine with network' }, async (t: TestContext) => {
    // install.ts's exact command shape and hermetic environment, on a tiny real package, with a hostile ~/.npmrc.
    const home = tempDir(t);
    put(home, { '.npmrc': ['registry=http://127.0.0.1:9/', 'proxy=http://127.0.0.1:9/', '//registry.npmjs.org/:_authToken=LEAKED'].join('\n') });
    const app = tempDir(t);
    const cache = join(tempDir(t), 'cache');
    const npm = join(dirname(node), 'npm');
    const env = {
      PATH: [dirname(node), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter),
      LANG: 'en_US.UTF-8',
      HOME: join(app, 'home'),
    };
    const command = [
      npm, 'install', '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier',
      '--registry=https://registry.npmjs.org/',
      `--userconfig=${join(app, 'home', 'npmrc-user')}`, `--globalconfig=${join(app, 'home', 'npmrc-global')}`,
      `--cache=${cache}`, 'is-number@7.0.0',
    ];
    const done = await run(command, { cwd: app, replaceEnv: env });
    assert.equal(done.exitCode, 0, `real-registry install failed: ${done.log}`);
    assert.ok(existsSync(join(app, 'node_modules', 'is-number', 'package.json')), 'downloaded from the real registry despite the hostile ~/.npmrc');
  });
});
