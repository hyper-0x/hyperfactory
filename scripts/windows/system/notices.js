// Runs inside the new system, on its own Node: every package in it with its version, where Debian keeps the
// source of exactly that version, and the licence texts that come with them. Written to standard output.
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');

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

section('The licence texts of the Debian packages');
// Each different text once, under the names of all it belongs to. A package without one stops the build.
const texts = new Map();
for (const [name] of packages) {
  const text = readFileSync(`/usr/share/doc/${name}/copyright`, 'utf8').trim();
  texts.set(text, [...(texts.get(text) ?? []), name]);
}
for (const [text, names] of texts) out.push(`\n--- ${names.join(', ')} ---\n\n${text}`);
process.stdout.write(`${out.join('\n')}\n`);
