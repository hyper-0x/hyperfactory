// Runs inside the trial system: our Linux sandbox, unchanged, doing one job per start.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const S = process.env['SERVICE']!;
const { runCheck } = await import(S + '/src/engine/check.ts');
const { addCopy, gitFolder } = await import(S + '/src/engine/git.ts');
const { selfTest } = await import(S + '/src/engine/self-test.ts');

const [job, word] = process.argv.slice(2);
const W = join(process.env['HOME']!, 'trial');
const signal = AbortSignal.timeout(job === 'sleep-check' ? 30 * 60_000 : 120_000);

/** A fresh copy of the project and a temporary folder, as a real run has. */
async function place() {
  const repo = join(W, 'repo');
  const copy: string = await addCopy(repo, join(W, 'copies'), { sha: 'HEAD' });
  const temp = join(W, `tmp-${Math.random().toString(36).slice(2)}`);
  mkdirSync(temp);
  return { copy, temp, gitFolder: await gitFolder(repo, signal) };
}
const check = async (command: string[], at: object) => await runCheck(command, at, signal) as { exitCode: number | null; log: string };

if (job === 'self-test') {
  const start = Date.now();
  await selfTest(join(W, 'data'));
  console.log(`passed, ${Date.now() - start} ms`);
}

if (job === 'acts') {
  const at = await place();
  for (const file of ['acts.js', 'brought.exe']) if (existsSync(join('/opt/inside', file))) copyFileSync(join('/opt/inside', file), join(at.copy, file));
  const route = readFileSync('/proc/net/route', 'utf8').split('\n').map((line) => line.split('\t')).find((field) => field[1] === '00000000');
  const gateway = route ? route[2]!.match(/../g)!.reverse().map((hex) => parseInt(hex, 16)).join('.') : '';
  console.log((await check(['sh', '-c', 'chmod +x brought.exe 2>/dev/null; exec "$0" acts.js "$1"', process.execPath, gateway], at)).log);
}

if (job === 'work') {
  const at = await place();
  for (const command of [['git', 'status', '--short'], ['git', 'log', '--oneline', '-1'], ['npm', 'test']]) {
    const start = Date.now();
    const result = await check(command, at);
    console.log(`${command.join(' ')}: exit ${result.exitCode}, ${Date.now() - start} ms`);
  }
}

// A check that counts seconds until it is told to stop: the computer sleeps meanwhile.
if (job === 'sleep-check') {
  const at = await place();
  writeFileSync(join(W, 'sleep-stop-file'), join(at.copy, 'stop'));
  const result = await check(['sh', '-c', 'n=0; while [ ! -e stop ]; do sleep 1; n=$((n+1)); done; echo "counted $n"'], at);
  console.log(`check ended: exit ${result.exitCode}, ${result.log.trim()}`);
}

// A harmless program with a planted word, made to crash inside the sandbox.
if (job === 'crash') {
  const result = await check(['sh', '-c', 'PLANTED="$0" sleep 30 & sleep 1; kill -SEGV $!; wait $!; echo "crashed with $?"', word!], await place());
  console.log(result.log.trim());
}
process.exit();
