import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { identifier, invariant, loadJSON, MAX_CHUNK, number, Store } from './common.js';

async function hashFile(path, options) {
  const hash = createHash('sha256');
  for await (const data of createReadStream(path,options)) hash.update(data);
  return hash.digest('hex');
}
export async function writeAll(file, data, position) {
  let written = 0;
  while (written < data.length) {
    const result = await file.write(data,written,data.length-written,position+written);
    invariant(result.bytesWritten > 0,'Unable to write file',500); written += result.bytesWritten;
  }
}
export class Sink {
  constructor(dataDir, notify) {
    this.dir = join(dataDir,'downloads'); this.store = new Store(join(dataDir,'sinks.json'));
    this.jobs = {}; this.notify = notify; this.locks = new Set();
  }
  async init() {
    await mkdir(this.dir,{recursive:true}); this.jobs = await loadJSON(this.store.path,{});
    for (const job of Object.values(this.jobs)) {
      job.attempts = {};
      if (!['complete','cancelled','failed'].includes(job.status)) {
        job.status = 'receiving';
        try {
          let resumePath=job.partialPath;
          try { await stat(resumePath); }
          catch(e) {
            if (e.code !== 'ENOENT' || Object.keys(job.done).length !== job.chunkCount) throw e;
            // A crash can happen after the atomic final rename but before the
            // completed metadata is persisted. Validate the published file.
            resumePath=job.outputPath;
          }
          const s = await stat(resumePath);
          invariant(s.size === job.size,'Partial file size mismatch');
          for (const [index,chunk] of Object.entries(job.done)) {
            const start = Number(index)*job.chunkSize, end = Math.min(job.size,start+job.chunkSize)-1;
            if (await hashFile(resumePath,{start,end}) !== chunk.sha256) delete job.done[index];
          }
          if (resumePath === job.outputPath) {
            invariant(Object.keys(job.done).length === job.chunkCount,'Published file failed chunk verification');
            job.sha256=await hashFile(resumePath);
            invariant(!job.expectedSha256 || job.sha256 === job.expectedSha256.toLowerCase(),'Published file failed SHA-256 verification');job.status='complete';
          } else if (Object.keys(job.done).length === job.chunkCount) await this.finish(job);
        } catch (e) { job.status='failed'; job.error=`Resume validation: ${e.message}`; }
      }
    }
    await this.save();
  }
  save() { return this.store.save(this.jobs); }
  async prepare(spec) {
    identifier(spec.id); number(spec.size,1,512*1024**3,'file size');
    invariant(Number.isSafeInteger(spec.size),'Invalid file size');
    number(spec.chunkSize,65536,MAX_CHUNK,'chunk size'); invariant(Number.isInteger(spec.chunkSize),'Invalid chunk size');
    const chunkCount = Math.ceil(spec.size/spec.chunkSize); invariant(chunkCount <= 65536,'Too many chunks; increase chunk size');
    invariant(typeof spec.filename === 'string' && spec.filename.length <= 150 && /^[^<>:"/\\|?*\x00-\x1f]+$/.test(spec.filename) && !spec.filename.endsWith('.'),'Invalid filename');
    if (spec.expectedSha256) invariant(/^[a-f0-9]{64}$/i.test(spec.expectedSha256),'Expected SHA-256 must contain 64 hex characters');
    if (this.jobs[spec.id]) {
      const existing = this.jobs[spec.id];
      invariant(existing.url === spec.url && existing.size === spec.size && existing.chunkSize === spec.chunkSize,'Job identifier collision',409);
      return this.summary(existing);
    }
    const filename = `${spec.id.slice(0,8)}-${spec.filename}`;
    const outputPath = join(this.dir,filename), partialPath = outputPath+'.part';
    const file = await open(partialPath,'wx');
    try { await file.truncate(spec.size); await file.sync(); } finally { await file.close(); }
    const job = { ...spec, chunkCount,outputPath,partialPath,status:'receiving',done:{},attempts:{},createdAt:Date.now() };
    this.jobs[spec.id] = job; await this.save(); return this.summary(job);
  }
  summary(job) {
    return { id:job.id,status:job.status,size:job.size,done:job.done,outputPath:job.outputPath,sha256:job.sha256,error:job.error };
  }
  authorize(id, index, attempt) {
    const job = this.jobs[identifier(id)]; invariant(job && job.status === 'receiving','Sink job is unavailable',409);
    number(index,0,job.chunkCount-1,'chunk index'); invariant(Number.isInteger(index),'Invalid chunk index'); identifier(attempt);
    if (!job.done[index]) job.attempts[index] = attempt;
    return { done:!!job.done[index] };
  }
  async accept(manifest, path, sha256) {
    const job = this.jobs[manifest.jobId]; invariant(job,'Unknown sink job',404);
    const index = manifest.index, start = index*job.chunkSize, end = Math.min(job.size,start+job.chunkSize)-1;
    invariant(Number.isInteger(index) && index >= 0 && index < job.chunkCount && manifest.start === start && manifest.end === end && manifest.size === job.size,'Chunk does not match the registered job');
    if (job.done[index]) { invariant(job.done[index].sha256 === sha256,'Duplicate chunk checksum mismatch',409); return { duplicate:true }; }
    invariant(job.status === 'receiving' && job.attempts[index] === manifest.attempt,'Stale or cancelled chunk',409);
    const key = `${job.id}:${index}`; invariant(!this.locks.has(key),'Chunk already being written',409); this.locks.add(key);
    try {
      const output = await open(job.partialPath,'r+'); let position = start;
      try {
        for await (const data of createReadStream(path)) { await writeAll(output,data,position); position += data.length; }
        invariant(position === end+1,'Chunk size mismatch'); await output.sync();
      } finally { await output.close(); }
      invariant(job.status === 'receiving' && job.attempts[index] === manifest.attempt,'Chunk cancelled during write',409);
      job.done[index] = {sha256,bytes:end-start+1}; delete job.attempts[index]; await this.save();
      await this.notify({kind:'chunk-complete',jobId:job.id,index,attempt:manifest.attempt,sha256,bytes:end-start+1});
      if (Object.keys(job.done).length === job.chunkCount) await this.finish(job);
      return { accepted:true };
    } finally { this.locks.delete(key); }
  }
  async finish(job) {
    if (job.status === 'verifying' || job.status === 'complete') return;
    job.status='verifying'; await this.save();
    try {
      const sha256 = await hashFile(job.partialPath);
      invariant(!job.expectedSha256 || sha256 === job.expectedSha256.toLowerCase(),'Final SHA-256 does not match the expected digest');
      invariant(job.status === 'verifying','Job cancelled while verifying',409);
      await rename(job.partialPath,job.outputPath); job.sha256=sha256; job.status='complete';
    } catch(e) { if (job.status !== 'cancelled') { job.status='failed'; job.error=e.message; } }
    await this.save(); await this.notify({kind:job.status === 'complete' ? 'job-complete':'job-failed',jobId:job.id,sha256:job.sha256,outputPath:job.outputPath,error:job.error});
  }
  async cancel(id) {
    const job = this.jobs[identifier(id)]; invariant(job,'Unknown job',404);
    if (!['complete','failed'].includes(job.status)) { job.status='cancelled'; job.attempts={}; await this.save(); }
    return this.summary(job);
  }
}
