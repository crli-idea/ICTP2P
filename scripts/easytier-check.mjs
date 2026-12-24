// Run native nodes without TUN on Linux, Windows and macOS.
import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir,networkInterfaces} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {spawn} from 'node:child_process';
import {startEasyTier} from '../src/easytier.js';
import {peerRequest} from '../src/common.js';

const binDir = process.env.ICTP_ET_BIN || (process.platform === 'win32' ? 'artifacts/web-test/ICTP2P/app/bin' : 'bin');
const secret = randomBytes(32).toString('hex');
const token = randomBytes(24).toString('hex');
const dir = await mkdtemp(join(tmpdir(),'ictp-et-'));
const localIP = process.env.ICTP_TEST_IP || Object.values(networkInterfaces()).flat()
  .find(a=>a.family==='IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address))?.address || '127.0.0.1';
const seed = spawn(join(binDir,process.platform==='win32'?'easytier-core.exe':'easytier-core'),
  ['--no-tun','--disable-ipv6','--disable-upnp','--stun-servers','--rpc-portal','127.0.0.1:31108',
    '--network-name','ictp-seed','--listeners',`udp://${localIP}:31109`,
    '--relay-network-whitelist','--relay-all-peer-rpc','--disable-relay-data'],
  {env:{...process.env,ET_NETWORK_SECRET:randomBytes(32).toString('hex')},stdio:'ignore',windowsHide:true});
const ended = once(seed,'close');
const origin = spawn(process.execPath,['scripts/container-lab-origin.js'],{stdio:'ignore'});
const nodes = [];
async function waitFor(name,fn,timeout=45000) {
  const until=Date.now()+timeout;
  while(Date.now()<until) {
    const result=await fn();
    if(result)return result;
    await delay(350);
  }
  throw Error('Timeout: '+name);
}
try {
  const quic = !process.argv.includes('--no-quic');
  for (const i of [1,2]) {
    const runtime = await startEasyTier({
      role:i===1?'coordinator':'agent',token,id:i===1?'home':'worker',
      port:31120+i,dataDir:join(dir,String(i)),allowDownload:i===2,
      coordinator:i===2?'http://10.203.0.1:31121':undefined,
    },{binDir,ip:`10.203.0.${i}`,udp:31109+i,seed:process.env.ICTP_TEST_SEED||`udp://${localIP}:${i===1?31109:31110}`,secret,quic,offline:true});
    nodes.push(runtime);
  }
  assert.equal(seed.exitCode,null);
  assert.equal(origin.exitCode,null);
  const [home,worker]=nodes;
  const api=(path,body)=>peerRequest(home.config,home.url+'/api/'+path,{body});
  await waitFor('P2P',async()=> (await home.mesh()).peers.some(p=>p.direct && p.ip==='10.203.0.2'));
  await waitFor('registration',()=>worker.registered);
  seed.kill();
  await ended;
  const sourceUrl='http://127.0.0.1:8790/sample.bin';
  const {sha256,size}=await (await fetch('http://127.0.0.1:8790/manifest')).json();
  await api('measure',{sourceUrl,bytes:1024*1024});
  const state=await waitFor('measurements',async()=>{
    const s=await api('state');
    return !s.measurement.running && s;
  });
  assert.deepEqual(state.measurement.errors,[]);
  assert.equal(state.links.filter(l=>l.mbps>0).length,2);
  const started=performance.now();
  const {id}=await api('jobs',{url:sourceUrl,expectedSha256:sha256,chunkSize:1024*1024});
  const file=await waitFor('download',async()=>{
    const job=(await api('state')).jobs.find(j=>j.id===id);
    if(job.status==='failed')throw Error(job.error);
    return job.status==='complete' && job;
  },120000);
  assert.deepEqual(file.plan.routes.map(r=>r.path),[['worker','home']]);
  assert.equal(file.receivedBytes,size);
  assert.equal(createHash('sha256').update(await readFile(file.outputPath)).digest('hex'),sha256);
  console.log(JSON.stringify({platform:process.platform,quic,links:state.links.map(({from,to,mbps})=>({from,to,mbps})),
    bytes:size,sha256,chunks:file.completedChunks,elapsedMs:Math.round(performance.now()-started)}));
} finally {
  await Promise.allSettled(nodes.map(node=>node.close()));
  origin.kill();
  seed.kill();
  await rm(dir,{recursive:true,force:true});
}
