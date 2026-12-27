// Writes every notice that has to go along with the app into one file.
//   node notices.mjs <repository> <node folder> <rust sysroot> <output file> [rust target; default the Mac's]
// Fails on a part that has neither a licence text nor a known licence.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

const [repo, node, sysroot, output, target = 'aarch64-apple-darwin'] = process.argv.slice(2);
const read = (file) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trim();
const NAMED = /^(licen[cs]e|notice|copying|copyright|unlicense|ofl)([-._].*)?$/i;
/** Licence files below a folder, test material left out. */
const licenceFiles = (folder) =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && NAMED.test(e.name) && !/\.(rs|js|json|svg|png)$/i.test(e.name))
    .map((e) => relative(folder, join(e.parentPath, e.name)))
    .filter((f) => !/(^|\/|-)tests?\/|(^|\/)target\//.test(f))
    .sort();

const standard = (id) => {
  const file = join(sysroot, 'share/doc/rust/licenses', `${id}.txt`);
  return existsSync(file) ? read(file) : null;
};

const out = [];
const section = (title) => out.push(`\n${'='.repeat(78)}\n${title}\n${'='.repeat(78)}\n`);
/** Each different text once, under the names of all it belongs to. */
function texts(entries) {
  const users = new Map();
  for (const [name, text] of entries) users.set(text, [...(users.get(text) ?? []), name]);
  for (const [text, names] of users) out.push(`\n--- ${names.join(', ')} ---\n\n${text}\n`);
}

out.push('Third-party notices for this application.');

section('Code and files taken from other projects');
out.push(read(join(repo, 'THIRD_PARTY.md')));
const own = [
  ...readdirSync(join(repo, 'licenses')).sort().map((f) => `licenses/${f}`),
  ...['desktop/ui', 'desktop/vendor'].flatMap((d) => licenceFiles(join(repo, d)).map((f) => `${d}/${f}`)),
];
texts(own.map((f) => [f, read(join(repo, f))]));

section('Node.js (the program that comes with this application, with the parts built into it)');
out.push(read(join(node, 'LICENSE')));

section('npm and the packages it brings');
const npm = join(node, 'lib/node_modules/npm');
const packages = [npm];
(function walk(modules) {
  for (const name of readdirSync(modules).sort()) {
    const folder = join(modules, name);
    if (name.startsWith('@')) walk(folder);
    else if (existsSync(join(folder, 'package.json'))) {
      packages.push(folder);
      if (existsSync(join(folder, 'node_modules'))) walk(join(folder, 'node_modules'));
    }
  }
})(join(npm, 'node_modules'));
const npmTexts = [];
for (const folder of packages) {
  const pkg = JSON.parse(read(join(folder, 'package.json')));
  const licence = pkg.license?.type ?? pkg.license;
  const name = `${pkg.name} ${pkg.version}`;
  const author = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name;
  out.push(`${name}  (${licence ?? 'see text'})${author ? `  ${author}` : ''}`);
  const files = readdirSync(folder).filter((f) => NAMED.test(f)).sort();
  for (const file of files) npmTexts.push([name, read(join(folder, file))]);
  if (files.length === 0) {
    if (!licence) throw new Error(`npm package ${name}: neither a licence text nor a licence name`);
    const text = standard(licence);
    if (text) npmTexts.push([name, text]);
  }
}
texts(npmTexts);

section('Rust standard library');
out.push(
  read(join(sysroot, 'share/doc/rust/COPYRIGHT-library.html'))
    .replace(/<style[\s\S]*?<\/style>/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n\s*\n+/g, '\n\n'),
);
texts(['MIT', 'Apache-2.0'].map((id) => [`Rust standard library, ${id}`, standard(id)]));

section('Rust crates built into the program');
const meta = JSON.parse(
  execFileSync(
    'cargo',
    ['metadata', '--format-version=1', '--locked', '--offline', `--filter-platform=${target}`, `--manifest-path=${join(repo, 'desktop/Cargo.toml')}`],
    { maxBuffer: 1 << 28 },
  ),
);
const byId = new Map(meta.packages.map((p) => [p.id, p]));
const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
// What is linked in: normal dependencies, without build tools and compiler plug-ins.
const linked = new Set([meta.packages.find((p) => p.name === 'hyperfactory').id]);
for (const id of linked) {
  for (const dep of nodes.get(id).deps) {
    if (!dep.dep_kinds.some((k) => k.kind === null)) continue;
    if (byId.get(dep.pkg).targets.some((t) => t.kind.includes('proc-macro'))) continue;
    linked.add(dep.pkg);
  }
}
const crates = [...linked]
  .filter((id) => !meta.workspace_members.includes(id))
  .map((id) => byId.get(id))
  .sort((a, b) => `${a.name} ${a.version}`.localeCompare(`${b.name} ${b.version}`, 'en'));
const crateTexts = [];
const unknown = [];
for (const crate of crates) {
  const name = `${crate.name} ${crate.version}`;
  const folder = dirname(crate.manifest_path);
  out.push(`${name}  (${crate.license ?? 'see text'})${crate.authors.length ? `  ${crate.authors.join(', ')}` : ''}`);
  const files = new Set(licenceFiles(folder));
  if (crate.license_file) files.add(crate.license_file);
  // The MPL asks that whoever gets the program is told where the source of those parts is.
  if (crate.license?.includes('MPL-2.0')) {
    out.push(`    source: https://crates.io/api/v1/crates/${crate.name}/${crate.version}/download`);
  }
  for (const file of [...files].sort()) crateTexts.push([name, read(join(folder, file))]);
  if (files.size === 0) {
    // No text in the crate: the standard text of one of the licences it offers.
    const offered = /\bAND\b/.test(crate.license ?? '') ? [] : (crate.license ?? '').split(/\s+OR\s+|\s*\/\s*|[()]/);
    const id = ['MIT', 'Apache-2.0', 'ISC', 'BSD-3-Clause', 'BSD-2-Clause'].find((l) => offered.includes(l) && standard(l));
    if (id) crateTexts.push([name, standard(id)]);
    // CC0 gives the work to the public and asks for no notice: its name above is enough.
    else if (!offered.includes('CC0-1.0')) unknown.push(`${name} (${crate.license})`);
  }
}
if (unknown.length > 0) throw new Error(`crates with neither a licence text nor a known licence: ${unknown.join(', ')}`);
texts(crateTexts);

writeFileSync(output, `${out.join('\n')}\n`);
console.log(`notices: ${packages.length} npm packages, ${crates.length} Rust crates`);
