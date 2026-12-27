// Runs inside the new system, on its own Node: every package in it with its version, where Debian keeps the
// source of exactly that version, and the licence texts that come with them. Written to standard output.
const { execFileSync } = require('node:child_process');
const { existsSync, readdirSync, readFileSync } = require('node:fs');

const NODE = '/usr/local/LICENSE';
const out = ['Third-party notices for the Linux system inside Hyperfactory for Windows.', ''];
const section = (title) => out.push('', '='.repeat(78), title, '='.repeat(78), '');
const format = '${Package}\t${Version}\t${source:Package}\t${source:Version}\t${db:Status-Abbrev}\n';
const packages = execFileSync('dpkg-query', ['-W', `-f=${format}`], { encoding: 'utf8' }).split('\n')
  .map((line) => line.split('\t'))
  .filter((fields) => fields[4]?.startsWith('ii'));

section(`Debian packages (${packages.length}), and where their sources are`);
for (const [name, version, source, sourceVersion] of packages) {
  out.push(`${name} ${version}  source: https://snapshot.debian.org/package/${source}/${encodeURIComponent(sourceVersion)}/`);
}

section('Node.js, in /usr/local, with the parts built into it');
out.push(`node ${process.version}`, '', readFileSync(NODE, 'utf8').trim());

section('npm, in /usr/local/lib/node_modules, and the packages it brings');
const npm = '/usr/local/lib/node_modules/npm';
const folders = [npm];
(function walk(modules) {
  for (const name of readdirSync(modules).sort()) {
    const folder = `${modules}/${name}`;
    if (name.startsWith('@')) walk(folder);
    else if (existsSync(`${folder}/package.json`)) {
      folders.push(folder);
      if (existsSync(`${folder}/node_modules`)) walk(`${folder}/node_modules`);
    }
  }
})(`${npm}/node_modules`);
const npmTexts = new Map();
for (const folder of folders) {
  const pkg = JSON.parse(readFileSync(`${folder}/package.json`, 'utf8'));
  const licence = pkg.license?.type ?? pkg.license;
  const name = `${pkg.name} ${pkg.version}`;
  const author = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name;
  out.push(`${name}  (${licence ?? 'see text'})${author ? `  ${author}` : ''}`);
  const files = readdirSync(folder).filter((f) => /^(licen[cs]e|notice|copying|copyright)([-._].*)?$/i.test(f)).sort();
  if (files.length === 0 && !licence) throw new Error(`npm package ${name}: neither a licence text nor a licence name`);
  for (const file of files) {
    const text = readFileSync(`${folder}/${file}`, 'utf8').trim();
    npmTexts.set(text, [...(npmTexts.get(text) ?? []), name]);
  }
}
for (const [text, names] of npmTexts) out.push(`\n--- ${names.join(', ')} ---\n\n${text}`);

section('The licence texts of the Debian packages');
// Each different text once, under the names of all it belongs to. A package without one stops the build.
const texts = new Map();
for (const [name] of packages) {
  const text = readFileSync(`/usr/share/doc/${name}/copyright`, 'utf8').trim();
  texts.set(text, [...(texts.get(text) ?? []), name]);
}
for (const [text, names] of texts) out.push(`\n--- ${names.join(', ')} ---\n\n${text}`);
process.stdout.write(`${out.join('\n')}\n`);
