// scripts/deps-check.ts on the package list of the Paperclip that the app installs, with a stand-in for
// the registry and the list of known problems.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { node, put, tempDir } from './helpers.ts';

/** Answers every `fetch` of the script from answers.json. */
const STAND_IN = `
import { readFileSync } from 'node:fs';
const answers = JSON.parse(readFileSync(new URL('./answers.json', import.meta.url), 'utf8'));
globalThis.fetch = async (url) => {
  if (url.endsWith('/querybatch')) return new Response('{"results":[]}');
  if (!(url in answers)) return new Response('', { status: 404 });
  return new Response(Buffer.from(answers[url], 'base64'));
};
`;

interface Options {
  /** What the carrying file really holds, beside itself. */
  carries?: Record<string, object>;
  /** What the lockfile says it holds. */
  listed?: Record<string, object>;
  integrity?: string;
  published?: string;
}

function check(t: TestContext, options: Options = {}) {
  const root = tempDir(t);
  const { carries = { 'node_modules/inner': { version: '2.0.0' } }, listed = { 'node_modules/inner': { version: '2.0.0' } } } = options;
  put(join(root, 'file'), {
    'package/package.json': '{"name":"outer","version":"1.0.0"}',
    ...Object.fromEntries(Object.entries(carries).map(([path, json]) => [`package/${path}/package.json`, JSON.stringify(json)])),
  });
  execFileSync('tar', ['-czf', join(root, 'file.tgz'), '-C', join(root, 'file'), 'package']);
  const bytes = readFileSync(join(root, 'file.tgz'));
  const url = 'https://registry.npmjs.org/outer/-/outer-1.0.0.tgz';
  const packages = {
    'node_modules/outer': { version: '1.0.0', resolved: url, integrity: options.integrity ?? `sha512-${createHash('sha512').update(bytes).digest('base64')}` },
    ...Object.fromEntries(Object.entries(listed).map(([path, entry]) => [`node_modules/outer/${path}`, { inBundle: true, ...entry }])),
  };
  const base64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64');
  const published = options.published ?? '2020-01-01T00:00:00Z';
  put(root, {
    'deps-allow.json': '{"installScripts":{},"young":{},"advisories":{}}',
    'package-lock.json': '{"packages":{}}',
    'src/paperclip/package/package-lock.json': JSON.stringify({ packages }),
    'fetch.mjs': STAND_IN,
    'answers.json': JSON.stringify({
      [url]: bytes.toString('base64'),
      'https://registry.npmjs.org/outer': base64({ time: { '1.0.0': published } }),
      'https://registry.npmjs.org/inner': base64({ time: { '2.0.0': published, '3.0.0': published } }),
    }),
  });
  mkdirSync(join(root, 'scripts'));
  copyFileSync(join(import.meta.dirname, '../scripts/deps-check.ts'), join(root, 'scripts/deps-check.ts'));
  const run = spawnSync(node, ['--import', pathToFileURL(join(root, 'fetch.mjs')).href, join(root, 'scripts/deps-check.ts')], { encoding: 'utf8' });
  return { status: run.status, said: run.stdout + run.stderr };
}

test("Paperclip's package list is checked too, and what a package carries must be what the list says", (t) => {
  const good = check(t);
  assert.equal(good.status, 0, good.said);
  assert.match(good.said, /2 locked dependencies checked/);
});

test('a young package in that list is a problem', (t) => {
  const run = check(t, { published: new Date().toISOString() });
  assert.equal(run.status, 1);
  assert.match(run.said, /PROBLEM: npm outer@1\.0\.0: only 0\.0 days old/);
});

test('a carried package that the list does not name, names otherwise, or that is not there', (t) => {
  const extra = check(t, { carries: { 'node_modules/inner': { version: '2.0.0' }, 'node_modules/@x/hidden': { version: '6.6.6' } } });
  assert.match(extra.said, /carries node_modules\/@x\/hidden@6\.6\.6, which the lockfile does not list/);
  const other = check(t, { listed: { 'node_modules/inner': { version: '3.0.0' } } });
  assert.match(other.said, /carries node_modules\/inner@2\.0\.0, the lockfile says 3\.0\.0/);
  const gone = check(t, { carries: {} });
  assert.match(gone.said, /does not carry node_modules\/inner/);
  assert.deepEqual([extra.status, other.status, gone.status], [1, 1, 1]);
});

test('a carried install script must be marked in the list, and the file must match its checksum', (t) => {
  const scripted = check(t, { carries: { 'node_modules/inner': { version: '2.0.0', scripts: { postinstall: 'x' } } } });
  assert.match(scripted.said, /install script that the lockfile does not mark/);
  const swapped = check(t, { integrity: `sha512-${createHash('sha512').update('other').digest('base64')}` });
  assert.match(swapped.said, /does not match the checksum/);
  assert.deepEqual([scripted.status, swapped.status], [1, 1]);
});
