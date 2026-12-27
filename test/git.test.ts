// Removing copies of the repository, also after a crash.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { addCopy, forgetLostCopies, openRepo, removeCopy, takeBase } from '../src/engine/git.ts';
import { cleanup, git, initRepo, node, tempDir } from './helpers.ts';

test('after a crash, copies of ours that are gone are unregistered and live ones stay', async (t) => {
  const root = tempDir(t);
  const repo = initRepo(join(root, 'repo'));
  const own = await openRepo(repo, join(root, 'data'));
  await takeBase(own, 'main');
  const folder = join(root, 'worktrees');
  mkdirSync(folder);
  const baseSha = String(git(repo, 'rev-parse', 'HEAD')).trim();
  const lost = await addCopy(own, join(folder, 'one'), { branch: 'factory/one', baseSha });
  const live = await addCopy(own, join(folder, 'two'), { sha: baseSha });
  rmSync(lost, { recursive: true });
  await forgetLostCopies(own, folder);
  const list = String(git(own.git, 'worktree', 'list', '--porcelain'));
  assert.ok(!list.includes(lost) && list.includes(live), list);
  git(own.git, 'branch', '-D', 'factory/one');
});

test('copies of one repository are made and removed one at a time: git fails on an entry that is half written', async (t) => {
  const root = tempDir(t);
  const repo = initRepo(join(root, 'repo'));
  const sha = String(git(repo, 'rev-parse', 'HEAD')).trim();
  const own = await openRepo(repo, join(root, 'data'));
  await takeBase(own, 'main');
  // A git that notes when each `worktree` command starts and ends, and takes its time.
  const real = execFileSync('/bin/sh', ['-c', 'command -v git']).toString().trim();
  const bin = join(root, 'bin');
  const log = join(root, 'log');
  mkdirSync(bin);
  const script = `#!/bin/sh
case " $* " in *" worktree "*) ;; *) exec '${real}' "$@" ;; esac
echo start >> '${log}'; sleep 0.1; '${real}' "$@"; code=$?; echo end >> '${log}'; exit $code
`;
  writeFileSync(join(bin, 'git'), script, { mode: 0o755 });
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = bin + delimiter + path;
  await Promise.all(['one', 'two', 'three'].map(async (name) => removeCopy(own, await addCopy(own, join(root, name), { sha }))));
  const seen = readFileSync(log, 'utf8').trim().split('\n');
  assert.deepEqual(seen, Array.from({ length: 6 }, () => ['start', 'end']).flat());
});

test('folders nested deeper than the longest path are deleted, and links in them are not followed', async (t) => {
  const root = tempDir(t);
  const users = join(root, 'users');
  mkdirSync(users);
  const repo = initRepo(join(root, 'repo'));
  const own = await openRepo(repo, join(root, 'data'));
  const deep = await addCopy(own, join(root, 'copies'), { sha: await takeBase(own, 'main') });
  writeFileSync(join(users, 'file'), 'x');
  symlinkSync(users, join(deep, 'link'));
  cleanup(t, () => { execFileSync('/bin/rm', ['-rf', deep]); });
  execFileSync(node, ['-e', `const fs = require('node:fs'); for (let i = 0; i < 25; i++) { fs.mkdirSync('d'.repeat(200)); process.chdir('d'.repeat(200)); fs.symlinkSync(process.argv[1], 'link'); }`, users], { cwd: deep });
  await removeCopy(own, deep);
  assert.equal(existsSync(deep), false);
  assert.deepEqual(readdirSync(users), ['file']);
  assert.equal(String(git(own.git, 'worktree', 'list')).trim().split('\n').length, 1);
});
