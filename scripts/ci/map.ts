// Writes CODE_MAP.md, the map of our own code. With --check: fails when the map is out of date or a comment is missing.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, posix } from 'node:path';

const HEAD = `# Code map

Made by \`npm run map\` (scripts/ci/map.ts). Do not edit it by hand: change the file's first comment, or the script.

## Where to start

- Run states: \`src/contract.ts\`, \`src/core/machine.ts\`, \`src/engine/engine.ts\`, \`web/src/common.tsx\`, \`desktop/src/model.rs\`
- A check: \`src/engine/check.ts\`, \`src/engine/prepare.ts\`, \`src/core/guards.ts\` (config)
- The sandbox: \`src/engine/sandbox.ts\`, \`src/engine/sandbox-linux.ts\`, \`src/engine/self-test.ts\`
- A sign-in: \`src/connections/connections.ts\`, \`src/connections/signin.ts\`, \`src/connections/tools/adapter.ts\`
- A screen: \`desktop/src/screens/mod.rs\`, \`desktop/src/app.rs\`, \`desktop/src/model.rs\`
- A component: \`desktop/ui/src/components/mod.rs\`, \`desktop/src/bin/gallery.rs\`
- A theme: \`desktop/ui/src/theme.rs\`, \`desktop/ui/themes\`, \`desktop/ui/src/tokens.rs\`
- Paperclip: \`src/paperclip/paperclip.ts\`, \`src/paperclip/tasks.ts\`
- The installer: \`scripts/package/linux.sh\`, \`scripts/package/mac.sh\`, \`.github/workflows/package.yml\`
- CI: \`.github/workflows/ci.yml\`, \`scripts/ci/affected.ts\`, \`scripts/ci/local.sh\`

## One run, from request to published (desktop window)

\`desktop/src/app.rs\` → \`desktop/client/src/service.rs\` → \`src/server/server.ts\` → \`src/engine/engine.ts\` →
\`src/store/store.ts\` and \`src/core/machine.ts\` → \`src/engine/git.ts\` (copy) → \`src/connections/worker.ts\` (build) →
\`src/engine/check.ts\` → \`src/connections/worker.ts\` (review) → approval in \`desktop/src/screens/run.rs\` →
\`src/server/server.ts\` → \`src/engine/engine.ts\` → \`src/engine/git.ts\` (publish)

## Modules

- Window and design system: \`desktop/ui\`, \`desktop/src\`
- Service and approval rules: \`src/core\`, \`src/store\`, \`src/server\`, \`src/engine/engine.ts\`, \`gate.ts\` and \`git.ts\` beside it
- AI tools and sandboxes: \`src/connections\`, the rest of \`src/engine\`
- Connections to other programs: \`src/paperclip\`
- Builds and packages: \`scripts\`, \`.github\`, \`desktop/wsl\`

Window and service agree in two files that must match: \`src/contract.ts\` and \`desktop/client/src/types.rs\`.
`;

const SKIPPED = ['node_modules', 'target', 'vendor', 'dist'];
const CODE = /\.(ts|tsx|rs|mjs|js|sh|ps1|pl|c)$|^scripts\/.*\/[^./]+$/;
const TEST = /^test\/|\/tests?\/|\.test\.ts$|[/_]tests\.rs$/;
const CRATES: Record<string, string> = { factory_ui: 'desktop/ui', factory_client: 'desktop/client', hyperfactory_wsl: 'desktop/wsl' };

const short = (names: string[], most: number) => [...names.slice(0, most), ...(names.length > most ? [`+${names.length - most}`] : [])].join(', ');
const found = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((match) => match[1]!);

function walk(root: string, folder: string): string[] {
  if (!existsSync(join(root, folder))) return [];
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = `${folder}/${entry.name}`;
    if (entry.isDirectory()) return SKIPPED.includes(entry.name) ? [] : walk(root, path);
    return CODE.test(path) ? [path] : [];
  });
}

/** The first sentence of the comment at the top of a file, or '' when there is none. */
export function firstComment(text: string): string {
  const lines = text.split(/\r?\n/);
  while (/^(#!|$)/.test(lines[0] ?? 'x')) lines.shift();
  const mark = /^(\/\/!?|\/\*\*?|#(?!\[|include|define))/.exec(lines[0] ?? '')?.[1];
  if (!mark) return '';
  const block: string[] = [];
  for (const line of lines) {
    if (mark.startsWith('/*')) block.push(line.replace(/^\s*(\/\*\*?|\*(?!\/))|\*\/.*$/g, ''));
    // An indented line is an example of how to call the file: the description ends before it.
    else if (line.startsWith(mark) && !/^ {3}/.test(line.slice(mark.length))) block.push(line.slice(mark.length));
    else break;
    if (line.includes('*/') && mark.startsWith('/*')) break;
  }
  const whole = block.join(' ').split(/\s+/).join(' ').replace(/ \((app\/)?SPEC\.md[^)]*\)/g, '').trim();
  const sentence = whole.split(/(?<=[.?!])\s+(?=[A-Z`"[]|node )/)[0]!;
  return sentence.length <= 120 ? sentence.replace(/([^.?!])$/, '$1.') : `${sentence.slice(0, 120).replace(/\s+\S*$/, '')} …`;
}

const exported = (path: string, text: string) => found(text, path.endsWith('.rs')
  ? /^pub (?:(?:async|unsafe|const(?= fn)) )*(?:fn|struct|enum|trait|type|const|static|mod) (\w+)/gm
  : /^export (?:default )?(?:async )?(?:function\*?|const|let|class|interface|type|enum) ([\w$]+)/gm);

/** Which of `files` this one imports, includes, starts or names. */
function uses(path: string, text: string, files: string[]): string[] {
  const code = text.replace(/^\s*(\/\/|\/?\*|#(?!\[)).*$/gm, '');
  const folder = posix.dirname(path);
  const hits = found(code, /(?:['"](?=\.\.?\/)|include_(?:str|bytes)!\(\s*")([^'"\n]+)['"]/g).map((to) => posix.join(folder, to));
  if (path.endsWith('.rs')) {
    const source = `${path.split('/src/')[0]}/src`;
    const own = /\/(lib|main|mod)\.rs$/.test(path) ? folder : path.slice(0, -3);
    const named = found(code, /\bcrate::(\w+)/g);
    for (const group of found(code, /\bcrate::\{([^;]*)\}/g)) named.push(...found(group.replace(/\{[^}]*\}/g, ''), /(?:^|,)\s*(\w+)/g));
    for (const name of named) hits.push(`${source}/${name}.rs`, `${source}/${name}/mod.rs`);
    for (const name of found(code, /^\s*(?:pub(?:\(crate\))? )?mod (\w+);/gm)) hits.push(`${own}/${name}.rs`, `${own}/${name}/mod.rs`);
    for (const [crate, at] of Object.entries(CRATES)) if (code.includes(`${crate}::`)) hits.push(`${at}/src/lib.rs`);
  } else if (/^scripts\/(?!.*\.ts$)/.test(path)) {
    hits.push(...files.filter((file) => code.includes(file) || (posix.dirname(file) === folder && new RegExp(`(^|[\\s/"'])${basename(file).replaceAll('.', '\\.')}($|[\\s"')])`, 'm').test(code))));
  }
  return [...new Set(hits)].filter((hit) => hit !== path && files.includes(hit) && !/[/_]tests\.rs$/.test(hit)).sort();
}

export function build(root: string, head = HEAD): { map: string; missing: string[] } {
  const files = ['desktop', 'scripts', 'src', 'test', 'web/src'].flatMap((folder) => walk(root, folder)).sort();
  const missing: string[] = [];
  const folders = new Map<string, string[]>();
  const tests: string[] = [];
  for (const path of files) {
    const text = readFileSync(join(root, path), 'utf8');
    const about = firstComment(text);
    if (!about) missing.push(path);
    if (TEST.test(path)) {
      tests.push(`- \`${path}\`: ${about}`);
      continue;
    }
    const folder = posix.dirname(path);
    const names = exported(path, text);
    const used = uses(path, text, files).map((file) => (posix.dirname(file) === folder ? basename(file) : file));
    const line = [about, names.length ? `Has: ${short(names, 5)}.` : '', used.length ? `Uses: ${short(used, 5)}.` : ''];
    folders.set(folder, [...(folders.get(folder) ?? []), `- \`${basename(path)}\`: ${line.filter(Boolean).join(' ')}`]);
  }
  const parts = [...folders].sort(([a], [b]) => (a < b ? -1 : 1)).map(([folder, lines]) => `## ${folder}\n${lines.join('\n')}\n`);
  if (tests.length) parts.push(`## Tests\n${tests.join('\n')}\n`);
  return { map: [head, ...parts].join('\n'), missing };
}

/** What is wrong with the map in `root`, one plain sentence each. */
export function check(root: string, head = HEAD): string[] {
  const { map, missing } = build(root, head);
  const problems = missing.map((path) => `${path} has no first comment: add one line at its top that says what it does.`);
  for (const path of found(head, /`([\w.-]*\/[\w./-]+)`/g)) {
    if (!existsSync(join(root, path))) problems.push(`The map's "Where to start" names ${path}, which is not there: correct scripts/ci/map.ts.`);
  }
  const file = join(root, 'CODE_MAP.md');
  const written = existsSync(file) ? readFileSync(file, 'utf8').replaceAll('\r\n', '\n') : '';
  if (written !== map) problems.push('CODE_MAP.md is out of date: run `npm run map` and commit it.');
  return problems;
}

if (import.meta.main) {
  const root = join(import.meta.dirname, '../..');
  if (process.argv.includes('--check')) {
    const problems = check(root);
    for (const problem of problems) console.error(problem);
    process.exit(problems.length ? 1 : 0);
  }
  writeFileSync(join(root, 'CODE_MAP.md'), build(root).map);
}
