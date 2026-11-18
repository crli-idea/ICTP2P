import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,writeFile,open,rm,readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,dirname,basename,resolve } from 'node:path';
import { randomBytes,createHash } from 'node:crypto';
import { Sink } from '../src/sink.js';

const hash=data => createHash('sha256').update(data).digest('hex');
async function setup(t) {
  const dir=await mkdtemp(join(tmpdir(),'ictp2p-sink-'));
  t.after(async() => {assert.equal(resolve(dirname(dir)),resolve(tmpdir()));assert.ok(basename(dir).startsWith('ictp2p-sink-'));await rm(dir,{recursive:true,force:true});});
  const data=randomBytes(128*1024),sink=new Sink(dir,async() => {});await sink.init();
  await sink.prepare({id:'job',url:'http://example.test/file',size:data.length,chunkSize:65536,filename:'file.bin',expectedSha256:hash(data)});
  return {dir,data,sink};
}
async function accept(f,index) {
  const start=index*65536,end=start+65535,data=f.data.subarray(start,end+1),path=join(f.dir,`chunk-${index}`),attempt=`attempt-${index}`;
  await writeFile(path,data);f.sink.authorize('job',index,attempt);
  await f.sink.accept({jobId:'job',index,attempt,start,end,size:f.data.length},path,hash(data));
}
test('resume detects a corrupted recorded chunk and schedules it again',async t => {
  const f=await setup(t);await accept(f,0);
  const handle=await open(f.sink.jobs.job.partialPath,'r+');try {await handle.write(Buffer.from([f.data[0]^255]),0,1,0);}finally {await handle.close();}
  const restarted=new Sink(f.dir,async() => {});await restarted.init();assert.equal(restarted.jobs.job.status,'receiving');assert.deepEqual(restarted.jobs.job.done,{});
});
test('crash after final rename is recovered from verified published chunks',async t => {
  const f=await setup(t);await accept(f,0);await accept(f,1);assert.equal(f.sink.jobs.job.status,'complete');
  f.sink.jobs.job.status='verifying';delete f.sink.jobs.job.sha256;await f.sink.save();
  const restarted=new Sink(f.dir,async() => {});await restarted.init();assert.equal(restarted.jobs.job.status,'complete');assert.equal(restarted.jobs.job.sha256,hash(f.data));assert.deepEqual(await readFile(restarted.jobs.job.outputPath),f.data);
});
