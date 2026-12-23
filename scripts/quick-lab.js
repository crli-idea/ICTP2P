// Run the working tree without rebuilding services or touching live device identities.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdirSync,writeFileSync} from 'node:fs';
import {performance} from 'node:perf_hooks';

const root=fileURLToPath(new URL('../',import.meta.url));
const all=process.argv.includes('--all');
const report={started:new Date().toISOString(),host:process.platform,mode:all?'matrix':'quick',checks:[]};
const execute=promisify(execFile);
async function command(file,args,timeout=180000) {
  return execute(file,args,{cwd:root,encoding:'utf8',windowsHide:true,timeout});
}
function record(name,status,message,ms=0) {
  console.log(`[${status}] ${name} ${message}`);
  report.checks.push({name,status,message,ms});
  if(status==='FAIL') process.exitCode=1;
}
async function run(name,file,args) {
  const start=performance.now();
  try {
    const {stdout}=await command(file,args);
    const ms=Math.round(performance.now()-start);
    const count=stdout.match(/(?:#|ℹ) pass (\d+)/)?.[1];
    if(count==='0') throw new Error('No tests ran');
    record(name,'PASS',`${count?count+' tests, ':''}${ms} ms`,ms);
  } catch(error) {
    console.error([error.stdout,error.stderr,error.message].join('\n').slice(-2500));
    record(name,'FAIL',`exit ${error.code ?? error.signal ?? 'unknown'}`,Math.round(performance.now()-start));
  }
}
const suite=['--test','--test-concurrency=1',...(all ? ['test/*.test.js'] :
  ['test/control.test.js','test/planner.test.js','test/sink.test.js'])];
const pending=[run(`Host ${process.platform} / Node.js`,process.execPath,suite)];
const [engine,adb]=await Promise.all([
  command('docker',['info','--format','{{.OSType}}'],10000).catch(()=>({})),
  command('adb',['devices'],10000).catch(()=>({})),
]);
if(engine.stdout?.trim()==='linux') {
  const labImage=process.env.ICTP_TEST_IMAGE || 'ictp2p-node:wan-lab';
  const mounts=['run','--rm','--network=none','-v',`${resolve(root,'src')}:/app/src:ro`,
    '-v',`${resolve(root,'test')}:/app/test:ro`,'-v',`${resolve(root,'web')}:/app/web:ro`,
    '-v',`${resolve(root,'package.json')}:/app/package.json:ro`,'-w','/app'];
  pending.push(run('Linux Docker / Node.js','docker',[...mounts,labImage,'node',...suite]));
  pending.push(run('SSH CA / Go','docker',['run','--rm','-v',`${resolve(root,'headscale-ui/sshca')}:/src:ro`,
    '-v','ictp-go-mod:/go/pkg/mod','-v','ictp-go-build:/root/.cache/go-build','-w','/src',
    'golang:1.27.3-alpine','go','test','-mod=readonly','-count=1','./...']));
} else {
  record('Linux Docker / SSH CA','FAIL','Linux Docker engine unavailable');
}
await Promise.all(pending);
const connected=adb.stdout?.split(/\r?\n/).filter(line=>/^\S+\s+device$/.test(line)).length || 0;
record('Android VPN','SKIP',connected ? `${connected} device(s) connected, no ICTP2P APK yet` :
  'No authorized device or emulator, no ICTP2P APK yet');
record('Windows service / driver','SKIP','Requires an isolated clean Windows installation');
record('WireGuard / double NAT','SKIP','Run npm run test:wan for the separate network lab');
mkdirSync(resolve(root,'artifacts'),{recursive:true});
report.elapsedMs=Date.now()-Date.parse(report.started);
console.log(`Elapsed ${report.elapsedMs} ms`);
writeFileSync(resolve(root,`artifacts/${report.mode}-lab.json`),JSON.stringify(report,null,2)+'\n');
