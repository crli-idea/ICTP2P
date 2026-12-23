import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes,createHash } from 'node:crypto';
import { mkdtemp,readFile,rm,stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,dirname,basename,resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startRuntime } from '../src/runtime.js';
import { inspectOrigin } from '../src/origin.js';
import { request } from '../src/common.js';

const token='test-token-for-local-peers-only';
async function until(check,timeout=20000) {
  const deadline=Date.now()+timeout;let value;
  while (Date.now()<deadline) {value=await check();if (value) return value;await delay(40);}
  throw new Error('Timed out waiting for integration condition');
}
async function fixture(t,{size=512*1024,slow=false}={}) {
  const dir=await mkdtemp(join(tmpdir(),'ictp2p-test-')),data=randomBytes(size),sha256=createHash('sha256').update(data).digest('hex');
  const origin=createServer(async(req,res) => {
    const match=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (!match) {res.writeHead(200);res.end(data);return;}
    const start=Number(match[1]),end=Number(match[2]);
    if (end>=size || start>end) {res.writeHead(416);res.end();return;}
    res.writeHead(206,{'content-range':`bytes ${start}-${end}/${size}`,'content-length':end-start+1,etag:'"integration-v1"'});
    if (slow && end>start) await delay(120);
    res.end(data.subarray(start,end+1));
  });
  await new Promise(r => origin.listen(0,'127.0.0.1',r));
  const source=`http://127.0.0.1:${origin.address().port}/file.bin`,apps=[];
  t.after(async() => {
    for (const app of [...apps].reverse()) await app.close();origin.closeAllConnections();await new Promise(r => origin.close(r));
    assert.equal(resolve(dirname(dir)),resolve(tmpdir()));assert.ok(basename(dir).startsWith('ictp2p-test-'));await rm(dir,{recursive:true,force:true});
  });
  const home=await startRuntime({id:'home',role:'coordinator',port:0,dataDir:join(dir,'home'),token,allowDownload:false,upMbps:500,downMbps:500});apps.push(home);
  const a=await startRuntime({id:'a',name:'Origin worker',role:'agent',port:0,dataDir:join(dir,'a'),token,coordinator:home.url,upMbps:500,downMbps:500});apps.push(a);
  const relay=await startRuntime({id:'relay',name:'Relay',role:'agent',port:0,dataDir:join(dir,'relay'),token,coordinator:home.url,allowDownload:false,upMbps:500,downMbps:500});apps.push(relay);
  return {dir,data,sha256,source,home,a,relay,apps};
}
test('real all-pairs measurement, forced relay and byte-perfect aggregation',async t => {
  const f=await fixture(t),c=f.home.coordinator;
  const unauthorized=await fetch(f.home.url+'/api/state');assert.equal(unauthorized.status,401);
  await c.measure({sourceUrl:f.source,bytes:65536});assert.equal(c.measurement.pairCount,6);assert.equal(c.measurement.done,7);assert.equal(c.measurement.errors.length,0);
  await request(f.home.url+'/api/links',token,{method:'PATCH',body:{from:'a',to:'home',enabled:false}});
  const plan=c.plan('home',f.source);assert.ok(plan.rateMbps>0);assert.deepEqual(plan.routes.map(r => r.path),[['a','relay','home']]);
  const created=await request(f.home.url+'/api/jobs',token,{body:{url:f.source,sinkId:'home',chunkSize:65536,expectedSha256:f.sha256}});
  const job=await until(() => {const job=c.jobs.find(j => j.id === created.id);if (job?.status === 'failed') throw new Error(job.error);return job?.status === 'complete' && job;});
  assert.equal(job.sha256,f.sha256);assert.deepEqual(await readFile(job.outputPath),f.data);assert.ok(job.chunks.every(ch => ch.route.join('>') === 'a>relay>home'));
  const html=await fetch(f.home.url);assert.equal(html.status,200);assert.ok((await html.text()).includes('有向测速矩阵'));
});
test('receiver pulls each measured direction and relayed chunk, consuming each offer once',async t=>{
  const f=await fixture(t),c=f.home.coordinator;
  const consumed=[];
  for(const node of f.apps) {
    node.config.pullTransfers=true;
    const send=node.config.peerFetch;
    node.config.peerFetch=async(url,init)=>{
      if(url.includes('/peer/offers/'))consumed.push(url);
      return send(url,init);
    };
  }
  await c.measure({sourceUrl:f.source,bytes:65536});
  assert.equal(c.measurement.errors.length,0);
  assert.equal(consumed.length,6);
  await request(f.home.url+'/api/links',token,{method:'PATCH',body:{from:'a',to:'home',enabled:false}});
  const {id}=await c.createJob({url:f.source,sinkId:'home',chunkSize:65536,expectedSha256:f.sha256});
  const job=await until(()=>c.jobs.find(j=>j.id===id&&j.status==='complete'));
  assert.deepEqual(await readFile(job.outputPath),f.data);
  assert.equal(consumed.length,6+2*job.chunks.length);
  assert.equal(new Set(consumed).size,consumed.length);
  await assert.rejects(request(consumed.at(-1),token),{httpStatus:404});
});
test('a remote agent can be selected as the final aggregation node',async t => {
  const f=await fixture(t),c=f.home.coordinator;await c.measure({sourceUrl:f.source,bytes:65536});
  const {id}=await c.createJob({url:f.source,sinkId:'relay',chunkSize:65536,expectedSha256:f.sha256});
  const job=await until(() => {const j=c.jobs.find(j => j.id===id);if (j.status==='failed') throw new Error(j.error);return j.status==='complete' && j;});
  assert.equal(dirname(job.outputPath),join(f.dir,'relay','downloads'));assert.deepEqual(await readFile(job.outputPath),f.data);
});
test('a failed direct direction is bypassed through a working relay',async t => {
  const f=await fixture(t),c=f.home.coordinator;await c.measure({sourceUrl:f.source,bytes:65536});
  c.sources[f.source].a.mbps=20;c.links['a>home'].mbps=50;c.links['a>relay'].mbps=50;c.links['relay>home'].mbps=50;
  const deliver=f.a.peer.deliver.bind(f.a.peer);
  f.a.peer.deliver=async(task,path,sha256,step,signal) => {
    if (task.route[step+1]?.id === 'home') throw Object.assign(new Error('Simulated directed connection failure'),{failedLink:{from:'a',to:'home'}});
    return deliver(task,path,sha256,step,signal);
  };
  const {id}=await c.createJob({url:f.source,sinkId:'home',chunkSize:65536,expectedSha256:f.sha256});
  const job=await until(() => {const j=c.jobs.find(j => j.id===id);if (j.status==='failed') throw new Error(j.error);return j.status==='complete' && j;});
  assert.ok(c.links['a>home'].retryAt>Date.now());assert.ok(job.chunks.some(ch => ch.route.join('>')==='a>relay>home'));assert.deepEqual(await readFile(job.outputPath),f.data);
});
test('reconnecting at the same address revalidates each affected direction',async t => {
  const f=await fixture(t), c=f.home.coordinator;
  await c.measure({sourceUrl:f.source,bytes:65536});
  const previous = f.a.peer.info();
  const measure = f.a.peer.measurePeer.bind(f.a.peer);
  let canReachHome = false;
  f.a.peer.measurePeer = async (target, bytes) => {
    if (target === f.home.url && !canReachHome) throw new Error('Home is temporarily unreachable');
    return measure(target,bytes);
  };
  f.a.config.connectionId = 'reconnected';
  await request(f.home.url+'/api/register',token,{body:{...previous,connectionId:f.a.config.connectionId}});
  assert.equal(c.links['a>home'].needsProbe,true);
  assert.equal(c.links['home>a'].needsProbe,true);
  assert.equal(c.links['relay>home'].needsProbe,false);

  await until(() => !c.links['home>a'].needsProbe && c.links['a>home'].mbps === 0);
  assert.equal(c.links['a>home'].needsProbe,true);
  canReachHome = true;
  c.links['a>home'].retryAt = 0;
  await until(() => !c.links['a>home'].needsProbe);
  assert.ok(c.links['a>home'].mbps > 0);
});
test('a temporary sink authorization failure preserves completed blocks and the source measurement',async t => {
  const f=await fixture(t,{size:2*1024**2,slow:true}), c=f.home.coordinator;
  await c.measure({sourceUrl:f.source,bytes:65536});
  const handle = f.relay.peer.handle.bind(f.relay.peer);
  let sinkAvailable = true;
  let refusals = 0;
  f.relay.peer.handle = async (req,res,path) => {
    if (!sinkAvailable && path.endsWith('/authorize')) {
      refusals++;
      res.writeHead(503);
      res.end();
      return true;
    }
    return handle(req,res,path);
  };
  const {id}=await c.createJob({url:f.source,sinkId:'relay',chunkSize:65536,expectedSha256:f.sha256});
  const job=c.jobs.find(job => job.id === id);
  const completed=await until(() => job.chunks.find(chunk => chunk.status === 'done'));
  const completedAttempt = completed.attempt;
  sinkAvailable = false;
  await until(() => refusals > 0 && job.status === 'waiting');
  assert.equal(c.sources[f.source].a.retryAt,undefined);
  assert.ok(job.chunks.filter(chunk => chunk.status === 'pending').every(chunk => chunk.tries === 0));
  sinkAvailable = true;
  await until(() => {
    if (job.status === 'failed') throw new Error(job.error);
    return job.status === 'complete';
  });
  assert.equal(completed.attempt,completedAttempt);
  assert.deepEqual(await readFile(job.outputPath),f.data);
});
test('a sink that disconnects and rejoins on the same port resumes its partial file',async t => {
  const f=await fixture(t,{size:2*1024**2,slow:true}), c=f.home.coordinator;
  await c.measure({sourceUrl:f.source,bytes:65536});
  const {id}=await c.createJob({url:f.source,sinkId:'relay',chunkSize:65536,expectedSha256:f.sha256});
  const job=c.jobs.find(job => job.id === id);
  const completed=await until(() => job.chunks.find(chunk => chunk.status === 'done'));
  const completedAttempt = completed.attempt;
  await f.relay.close();
  await until(() => job.status === 'waiting');
  const rejoined=await startRuntime({
    id:'relay', role:'agent', port:f.relay.port, dataDir:join(f.dir,'relay'),
    token, coordinator:f.home.url, allowDownload:false, upMbps:500, downMbps:500,
  });
  f.apps.push(rejoined);
  assert.equal(rejoined.peer.sink.jobs[id].done[completed.index].sha256,completed.sha256);
  await until(() => {
    if (job.status === 'failed') throw new Error(job.error);
    return job.status === 'complete';
  });
  assert.equal(completed.attempt,completedAttempt);
  assert.deepEqual(await readFile(job.outputPath),f.data);
});
test('a first node refusing dispatch does not lower its source rate',async t => {
  const f=await fixture(t), c=f.home.coordinator;
  await c.measure({sourceUrl:f.source,bytes:65536});
  const handle = f.a.peer.handle.bind(f.a.peer);
  let refused = false;
  f.a.peer.handle = async (req,res,path) => {
    if (path === '/peer/tasks' && !refused) {
      refused = true;
      res.writeHead(429);
      res.end();
      return true;
    }
    return handle(req,res,path);
  };
  const {id}=await c.createJob({url:f.source,sinkId:'home',chunkSize:65536});
  const job=c.jobs.find(job => job.id === id);
  await until(() => refused && job.status === 'waiting');
  assert.equal(c.sources[f.source].a.retryAt,undefined);
  assert.ok(job.chunks.every(chunk => chunk.tries === 0));
  await until(() => {
    if (job.status === 'failed') throw new Error(job.error);
    return job.status === 'complete';
  });
  assert.deepEqual(await readFile(job.outputPath),f.data);
});
test('an incorrect expected hash fails the job without publishing a final file',async t => {
  const f=await fixture(t),c=f.home.coordinator;await c.measure({sourceUrl:f.source,bytes:65536});
  const {id}=await c.createJob({url:f.source,sinkId:'home',chunkSize:65536,expectedSha256:'0'.repeat(64)});
  const job=await until(() => {const j=c.jobs.find(j => j.id===id);return j.status==='failed' && j;});
  assert.match(job.error,/SHA-256/);await assert.rejects(stat(f.home.peer.sink.jobs[id].outputPath),{code:'ENOENT'});
});
test('cancel stops acceptance and marks both coordinator and sink cancelled',async t => {
  const f=await fixture(t,{size:2*1024**2,slow:true}),c=f.home.coordinator;await c.measure({sourceUrl:f.source,bytes:65536});
  const {id}=await c.createJob({url:f.source,sinkId:'home',chunkSize:65536});
  await until(() => c.inflight.size>0);const job=c.jobs.find(j => j.id===id);await c.cancel(job);await delay(200);
  assert.equal(job.status,'cancelled');assert.equal(f.home.peer.sink.jobs[id].status,'cancelled');
  await assert.rejects(stat(f.home.peer.sink.jobs[id].outputPath),{code:'ENOENT'});
});
test('coordinator restart resumes already verified chunks and completes the file',async t => {
  const f=await fixture(t,{size:2*1024**2,slow:true}),c=f.home.coordinator;await c.measure({sourceUrl:f.source,bytes:65536});
  const {id}=await c.createJob({url:f.source,sinkId:'home',chunkSize:65536,expectedSha256:f.sha256});
  await until(() => c.jobs.find(j => j.id===id).chunks.filter(ch => ch.status==='done').length>=2);
  const count=c.jobs.find(j => j.id===id).chunks.filter(ch => ch.status==='done').length,port=f.home.port;await f.home.close();
  const restarted=await startRuntime({id:'home',role:'coordinator',port,dataDir:join(f.dir,'home'),token,allowDownload:false,upMbps:500,downMbps:500});f.apps.push(restarted);
  await restarted.coordinator.register(f.a.peer.info());await restarted.coordinator.register(f.relay.peer.info());
  assert.ok(restarted.coordinator.jobs.find(j => j.id===id).chunks.filter(ch => ch.status==='done').length>=count);
  const job=await until(() => {const j=restarted.coordinator.jobs.find(j => j.id===id);if (j.status==='failed') throw new Error(j.error);return j.status==='complete' && j;});
  assert.deepEqual(await readFile(job.outputPath),f.data);
});
test('source inspection rejects servers that ignore range requests',async t => {
  const server=createServer((req,res) => res.end('no ranges'));await new Promise(r => server.listen(0,'127.0.0.1',r));
  t.after(() => new Promise(r => {server.closeAllConnections();server.close(r);}));
  await assert.rejects(inspectOrigin(`http://127.0.0.1:${server.address().port}/file`),/Range/);
});
