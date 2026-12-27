// Checks every locked npm package and Rust crate: from the official registry, at least 7 days old,
// no known high, critical or malware report, no unexplained install script.
// Exceptions need a written reason in deps-allow.json. Run: npm run deps:check
// Two npm lockfiles: our own, and the one of the Paperclip that the app installs (src/paperclip/package).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MIN_AGE_DAYS = 7;
const root = new URL('../', import.meta.url);
const read = (file: string) => readFileSync(new URL(file, root), 'utf8');
type Reasons = Record<string, string>;
const allow = JSON.parse(read('deps-allow.json')) as { installScripts: Reasons; young: Reasons; advisories: Reasons };

interface Dep {
  ecosystem: 'npm' | 'crates.io';
  name: string;
  version: string;
  /** Copied into this repository, so it has no registry entry to compare. */
  local: boolean;
}
const problems: string[] = [];
const notes: string[] = [];
const deps = new Map<string, Dep>();
const add = (dep: Dep) => deps.set(`${dep.ecosystem}:${dep.name}@${dep.version}`, dep);

/** Packages that carry others inside their own file, and what the lockfile says is in there. */
const bundles = new Map<string, { id: string; entry: any; inside: Map<string, any> }>();
for (const lock of ['package-lock.json', 'src/paperclip/package/package-lock.json']) {
  if (!existsSync(new URL(lock, root))) continue;
  const packages: Record<string, any> = JSON.parse(read(lock)).packages;
  for (const [path, entry] of Object.entries(packages)) {
    if (!path) continue;
    const name: string = entry.name ?? path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
    if (entry.inBundle) {
      // It has no file of its own: it is checked as part of the file that carries it, below.
      let parent = path;
      do parent = parent.slice(0, Math.max(0, parent.lastIndexOf('/node_modules/')));
      while (packages[parent]?.inBundle);
      if (!parent) problems.push(`npm ${name}@${entry.version}: bundled, but in no package of ${lock}`);
      else {
        const id = `${parent.slice(parent.lastIndexOf('node_modules/') + 'node_modules/'.length)}@${packages[parent].version}`;
        const bundle = bundles.get(`${lock} ${parent}`) ?? { id, entry: packages[parent], inside: new Map() };
        bundle.inside.set(path.slice(parent.length + 1), entry);
        bundles.set(`${lock} ${parent}`, bundle);
      }
    } else {
      // Exactly the registry's own file for this name and version, not merely something on the registry.
      const file = `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${entry.version}.tgz`;
      if (entry.resolved !== file || !entry.integrity) {
        problems.push(`npm ${name}@${entry.version}: not its own file from the official registry, or no checksum`);
      }
    }
    if (entry.hasInstallScript && !allow.installScripts[name]) problems.push(`npm ${name}: has an install script with no written reason`);
    add({ ecosystem: 'npm', name, version: entry.version, local: false });
  }
}

if (existsSync(new URL('desktop/Cargo.lock', root))) {
  for (const block of read('desktop/Cargo.lock').split('[[package]]').slice(1)) {
    const field = (key: string) => new RegExp(`^${key} = "(.*)"$`, 'm').exec(block)?.[1];
    const [name = '', version = '', source] = [field('name'), field('version'), field('source')];
    if (source && source !== 'registry+https://github.com/rust-lang/crates.io-index') problems.push(`crate ${name}: not from crates.io (${source})`);
    else if (source && !field('checksum')) problems.push(`crate ${name}: no checksum`);
    add({ ecosystem: 'crates.io', name, version, local: !source });
  }
}

async function get(url: string, body?: unknown): Promise<string> {
  return (await download(url, body)).toString('utf8');
}

async function download(url: string, body?: unknown): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, {
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(120_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt === 3) throw new Error(`${url}: ${error}`); // no answer is a failed check
    }
  }
}

async function published({ ecosystem, name, version }: Dep): Promise<string | undefined> {
  if (ecosystem === 'npm') return JSON.parse(await get(`https://registry.npmjs.org/${name.replace('/', '%2f')}`)).time?.[version];
  const n = name.toLowerCase();
  const folder = n.length < 3 ? n.length : n.length === 3 ? `3/${n[0]}` : `${n.slice(0, 2)}/${n.slice(2, 4)}`;
  const lines = (await get(`https://index.crates.io/${folder}/${n}`)).trim().split('\n').map((line) => JSON.parse(line));
  const found = lines.find((line) => line.vers === version);
  if (found?.yanked) problems.push(`crate ${name}@${version}: withdrawn by its publisher`);
  return found?.pubtime;
}

async function eachLimit<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: limit }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  }));
}

const all = [...deps.values()];
const ages = eachLimit(all.filter((dep) => !dep.local), 24, async (dep) => {
  const id = `${dep.name}@${dep.version}`;
  const at = await published(dep);
  const days = at ? (Date.now() - Date.parse(at)) / 86_400_000 : NaN;
  if (days >= MIN_AGE_DAYS) return;
  if (allow.young[id]) notes.push(`${dep.ecosystem} ${id}: young, allowed: ${allow.young[id]}`);
  else problems.push(`${dep.ecosystem} ${id}: ${at ? `only ${days.toFixed(1)} days old` : 'publication date unknown'}`);
});

async function knownProblems(): Promise<void> {
  const advisories = new Map<string, string[]>();
  for (let i = 0; i < all.length; i += 500) {
    const part = all.slice(i, i + 500);
    const queries = part.map(({ ecosystem, name, version }) => ({ package: { ecosystem, name }, version }));
    const { results } = JSON.parse(await get('https://api.osv.dev/v1/querybatch', { queries }));
    part.forEach((dep, j) => {
      for (const { id } of results[j]?.vulns ?? []) advisories.set(id, [...(advisories.get(id) ?? []), `${dep.name}@${dep.version}`]);
    });
  }
  await eachLimit([...advisories], 8, async ([id, where]) => {
    const report = JSON.parse(await get(`https://api.osv.dev/v1/vulns/${id}`));
    const severity: string | undefined = report.database_specific?.severity;
    // RustSec marks "unmaintained" and similar notices as informational.
    const informational = report.affected?.some((a: any) => a.database_specific?.informational);
    const minor = !id.startsWith('MAL-') && (informational || severity === 'LOW' || severity === 'MODERATE');
    const line = `${id} in ${where.join(', ')}: ${report.summary ?? 'no summary'}`;
    if (minor) notes.push(line);
    else if (allow.advisories[id]) notes.push(`${line} (allowed: ${allow.advisories[id]})`);
    else problems.push(line);
  });
}
/** npm takes what a package carries from its file, not from the lockfile: the two must say the same. */
async function carried({ id, entry, inside }: { id: string; entry: any; inside: Map<string, any> }): Promise<void> {
  // Without its own file and checksum it is reported above, and there is nothing to compare with.
  if (!entry.resolved?.startsWith('https://registry.npmjs.org/') || !entry.integrity?.startsWith('sha512-')) return;
  const folder = mkdtempSync(join(tmpdir(), 'deps-check-'));
  try {
    const bytes = await download(entry.resolved);
    if (`sha512-${createHash('sha512').update(bytes).digest('base64')}` !== entry.integrity) {
      problems.push(`npm ${id}: its file does not match the checksum in the lockfile`);
      return;
    }
    const file = join(folder, 'package.tgz');
    writeFileSync(file, bytes);
    const tar = (...args: string[]) => execFileSync('tar', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const members = tar('-tzf', file).split('\n')
      .filter((name) => /^[^/]+\/(node_modules\/(@[^/]+\/)?[^/@]+\/)+package\.json$/.test(name));
    if (members.length) tar('-xzf', file, '-C', folder, ...members);
    const found = new Set<string>();
    for (const member of members) {
      const path = member.slice(member.indexOf('/') + 1, -'/package.json'.length);
      const real = JSON.parse(readFileSync(join(folder, member), 'utf8'));
      const locked = inside.get(path);
      found.add(path);
      if (!locked) problems.push(`npm ${id}: carries ${path}@${real.version}, which the lockfile does not list`);
      else if (locked.version !== real.version) problems.push(`npm ${id}: carries ${path}@${real.version}, the lockfile says ${locked.version}`);
      else if (!locked.hasInstallScript && ['preinstall', 'install', 'postinstall'].some((script) => real.scripts?.[script])) {
        problems.push(`npm ${id}: carries ${path} with an install script that the lockfile does not mark`);
      }
    }
    for (const path of inside.keys()) if (!found.has(path)) problems.push(`npm ${id}: does not carry ${path}, which the lockfile lists`);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

await Promise.all([ages, knownProblems(), eachLimit([...bundles.values()], 2, carried)]);

for (const note of notes) console.log(`note: ${note}`);
for (const problem of problems) console.error(`PROBLEM: ${problem}`);
const local = all.filter((dep) => dep.local).length;
console.log(`${all.length} locked dependencies checked (${local} local, not compared with a registry), ${problems.length} problems`);
process.exitCode = problems.length ? 1 : 0;
