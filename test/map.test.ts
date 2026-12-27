// The code map (scripts/ci/map.ts) says when a file was added or a first comment is missing.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { build, check } from '../scripts/ci/map.ts';

test('a file added, a comment missing', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'map-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'src'));
  const put = (name: string, text: string) => writeFileSync(join(root, name), text);
  put('src/one.ts', '// The first one.\nexport const one = 1;\n');
  put('CODE_MAP.md', build(root, '').map);
  assert.deepEqual(check(root, ''), []);

  put('src/two.ts', "import { one } from './one.ts';\n");
  const problems = check(root, '');
  assert.equal(problems.length, 2);
  assert.match(problems[0]!, /src\/two\.ts has no first comment/);
  assert.match(problems[1]!, /out of date/);

  put('src/two.ts', "// The second one.\nimport { one } from './one.ts';\n");
  const { map, missing } = build(root, '');
  assert.deepEqual(missing, []);
  assert.match(map, /- `two\.ts`: The second one\. Uses: one\.ts\./);
});
