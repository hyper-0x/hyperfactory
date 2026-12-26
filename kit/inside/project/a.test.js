const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
// npm, node, a child process and git, as an ordinary project check does.
test('git works in the copy', () => assert.equal(String(execFileSync('git', ['rev-parse', '--is-inside-work-tree'])).trim(), 'true'));
