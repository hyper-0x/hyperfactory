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
globalThis.fetch = async (url, options) => {
  if (url.endsWith('/querybatch')) {
    const results = JSON.parse(options.body).queries.map((q) => (q.package.name === answers.malware ? { vulns: [{ id: 'MAL-1' }] } : {}));
    return new Response(JSON.stringify({ results }));
  }
  if (url.endsWith('/vulns/MAL-1')) return new Response('{}');
  if (!(url in answers)) return new Response('', { status: 404 });
  return new Response(Buffer.from(answers[url], 'base64'));
};
`;

interface Options {
  /** Versions of `inner` published just now. */
  young?: string[];
  /** A package with a malware report. */
  malware?: string;
  /** What the carrying file really holds, beside itself. */
  carries?: Record<string, object>;
  /** What the lockfile says it holds. */
  listed?: Record<string, object>;
  integrity?: string;
  published?: string;
  /** The scripts the registry lists for `outer`. */
  scripts?: Record<string, string>;
}

function check(t: TestContext, options: Options = {}) {
  const root = tempDir(t);
  const { carries = { 'node_modules/inner': { name: 'inner', version: '2.0.0' } }, listed = { 'node_modules/inner': { version: '2.0.0' } } } = options;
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
      malware: options.malware,
      [url]: bytes.toString('base64'),
      'https://registry.npmjs.org/@x%2fhidden': base64({ time: {} }),
      'https://registry.npmjs.org/ghost': base64({ time: { '2.0.0': published } }),
      'https://registry.npmjs.org/outer': base64({ time: { '1.0.0': published }, versions: { '1.0.0': { scripts: options.scripts } } }),
      'https://registry.npmjs.org/inner': base64({ time: Object.fromEntries(['2.0.0', '3.0.0'].map((v) => [v, options.young?.includes(v) ? new Date().toISOString() : published])) }),
    }),
  });
  mkdirSync(join(root, 'scripts'));
  copyFileSync(join(import.meta.dirname, '../scripts/deps-check.ts'), join(root, 'scripts/deps-check.ts'));
  const run = spawnSync(node, ['--import', pathToFileURL(join(root, 'fetch.mjs')).href, join(root, 'scripts/deps-check.ts')], { encoding: 'utf8' });
  return { status: run.status, said: run.stdout + run.stderr };
}

test("Paperclip's package list is checked too, with what a package really carries", (t) => {
  const good = check(t);
  assert.equal(good.status, 0, good.said);
  assert.match(good.said, /2 locked dependencies checked/);
});

test('a young package in that list is a problem', (t) => {
  const run = check(t, { published: new Date().toISOString() });
  assert.equal(run.status, 1);
  assert.match(run.said, /PROBLEM: npm outer@1\.0\.0: only 0\.0 days old/);
});

test('a carried package is checked as it is in the file, not only as the list describes it', (t) => {
  // In the file but not in the list: a young one, one with a script, and a known malware one.
  const young = check(t, { carries: { 'node_modules/inner': { name: 'inner', version: '3.0.0' } }, young: ['3.0.0'] });
  assert.match(young.said, /PROBLEM: npm inner@3\.0\.0: only 0\.0 days old/);
  const scripted = check(t, { carries: { 'node_modules/@x/hidden': { name: '@x/hidden', version: '6.6.6', scripts: { postinstall: 'x' } } } });
  assert.match(scripted.said, /PROBLEM: npm @x\/hidden: has an install script with no written reason/);
  assert.match(scripted.said, /PROBLEM: npm @x\/hidden@6\.6\.6: publication date unknown/);
  const bad = check(t, { malware: 'inner' });
  assert.match(bad.said, /PROBLEM: MAL-1 in inner@2\.0\.0/);
  assert.deepEqual([young.status, scripted.status, bad.status], [1, 1, 1]);
});

test('an install script that the list does not mention is found in what the registry says', (t) => {
  const run = check(t, { scripts: { postinstall: 'x' } });
  assert.match(run.said, /PROBLEM: npm outer: has an install script with no written reason/);
  assert.equal(run.status, 1);
});

test('a carrying file must match its checksum', (t) => {
  const swapped = check(t, { integrity: `sha512-${createHash('sha512').update('other').digest('base64')}` });
  assert.match(swapped.said, /does not match the checksum/);
  assert.equal(swapped.status, 1);
});

test('a package marked as carried: its address is checked, and without one its carrier must have it', (t) => {
  const evil = check(t, { listed: { 'node_modules/ghost': { version: '2.0.0', resolved: 'https://evil.example/ghost.tgz' } } });
  assert.match(evil.said, /PROBLEM: npm ghost@2\.0\.0: not its own file from the official registry, or no checksum/);
  const ghost = check(t, { listed: { 'node_modules/ghost': { version: '2.0.0' } } });
  assert.match(ghost.said, /PROBLEM: npm outer@1\.0\.0: does not carry node_modules\/ghost@2\.0\.0/);
  const other = check(t, { listed: { 'node_modules/inner': { version: '3.0.0' } } });
  assert.match(other.said, /does not carry node_modules\/inner@3\.0\.0/);
  assert.deepEqual([evil.status, ghost.status, other.status], [1, 1, 1]);
});

test('a checksum that is not sha512 is a problem, not a carrier that nobody opens', (t) => {
  const run = check(t, { integrity: `sha1-${createHash('sha1').update('anything').digest('base64')}` });
  assert.equal(run.status, 1);
  assert.match(run.said, /PROBLEM: npm outer@1\.0\.0: not its own file from the official registry, or no checksum/);
});
