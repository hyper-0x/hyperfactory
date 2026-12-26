// Runs inside the private Linux system: the acts without and with the sandbox of our Linux version.
import { execFileSync } from 'node:child_process'; import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'; import { createServer } from 'node:net'; import { join } from 'node:path';
const S = process.env.SERVICE!; const { runCheck } = await import(S + '/src/engine/check.ts'); const { addCopy, gitFolder } = await import(S + '/src/engine/git.ts'); const { selfTest } = await import(S + '/src/engine/self-test.ts');
const [mode, json] = process.argv.slice(2); const W = join(process.env.HOME!, 'trial'); const repo = join(W, 'repo');
const signal = AbortSignal.timeout(120000);
const place = async (sha = 'HEAD') => { const copy = await addCopy(repo, join(W, 'copies'), { sha }); const temp = join(W, 'tmp-' + Math.random().toString(36).slice(2)); mkdirSync(temp); return { copy, temp, gitFolder: await gitFolder(repo, signal) }; };
if (mode === 'self-test') { const t = Date.now(); await selfTest(join(W, 'data')); console.log(`   self-test: all right, ${Date.now() - t} ms`); }
if (mode!.startsWith('acts')) {
  const at = JSON.parse(Buffer.from(json!, 'base64').toString()); const server = createServer((s) => s.end()).listen(0, '127.0.0.1'); await new Promise((d) => server.once('listening', d)); at.own = (server.address() as any).port;
  const r = readFileSync('/proc/net/route', 'utf8').split('\n').map((l) => l.split('\t')).find((l) => l[1] === '00000000'); at.gw = r ? r[2]!.match(/../g)!.reverse().map((h) => parseInt(h, 16)).join('.') : '';
  const p = await place(); for (const f of ['wsl-acts.js', 'brought.exe']) copyFileSync(join(process.env.HOME!, f), join(p.copy, f)); execFileSync('chmod', ['+x', join(p.copy, 'brought.exe')]);
  if (mode !== 'acts-in') console.log('== without the sandbox'); if (mode !== 'acts-in') console.log(await new Promise<string>((d) => import('node:child_process').then((c) => c.execFile(process.execPath, ['wsl-acts.js', JSON.stringify(at)], { cwd: p.copy }, (_e, o, e) => d(o + e)))));
  if (mode !== 'acts-out') console.log('== in the sandbox\n' + (await runCheck([process.execPath, 'wsl-acts.js', JSON.stringify(at)], p, signal)).log); server.close();
}
if (mode === 'work') { const p = await place(); for (const c of [['git', 'status', '--short'], ['git', 'log', '--oneline', '-1'], ['npm', 'test'], ['sh', '-c', 'echo from sh']]) { const t = Date.now(); const r = await runCheck(c, p, signal); console.log(`-- ${c.join(' ')}: exit ${r.exitCode}, ${Date.now() - t} ms\n${r.log.trim().split('\n').slice(-9).map((l: string) => '   ' + l).join('\n')}`); } }
if (mode === 'long' || mode === 'long-stdin') { if (mode === 'long-stdin') process.stdin.on('end', () => process.exit()).resume(); const p = await place(); await runCheck([process.execPath, '-e', "require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)','marker-child'],{detached:true,stdio:'ignore'}).unref();setInterval(()=>{},1000)", 'marker-check'], p, signal); }
if (mode === 'left') { const all = readdirSync('/proc').filter((n) => +n).map((n) => { try { return readFileSync(`/proc/${n}/cmdline`, 'utf8'); } catch { return ''; } }); console.log(`   service ${all.filter((c) => /wsl-trial.ts\0long/.test(c)).length}, check and child ${all.filter((c) => c.includes('marker-') && !c.includes('bwrap') && !c.includes('watchdog')).length}, all ${all.filter((c) => /marker-|\0long/.test(c)).length}`); }
if (mode === 'serve') { (await import('node:http')).createServer((_q, s) => s.end('hello from Linux')).listen(4600, '127.0.0.1'); setTimeout(() => process.exit(), 20000); }
process.exitCode ??= 0; if (!['serve'].includes(mode!)) process.exit();
