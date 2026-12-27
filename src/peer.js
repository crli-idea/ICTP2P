import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, unlink, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { endpoint, identifier, invariant, json, jsonBody, MAX_CHUNK, number, publicError, RateGate, peerRequest, webURL } from './common.js';
import { fetchRange, inspectOrigin, measureOrigin } from './origin.js';
import { Sink, writeAll } from './sink.js';

export class Peer {
  constructor(config, notify) {
    this.config = config; this.tasks = new Map(); this.routeGates = new Map();
    this.offers = new Map();
    this.upload = new RateGate(config.upMbps); this.download = new RateGate(config.downMbps);
    this.cache = join(config.dataDir,'cache'); this.notifyCallback=notify;
    this.sink = new Sink(config.dataDir,event => this.notify(event));
  }
  info() {
    const {id,name,url,upMbps,downMbps,allowDownload,connectionId} = this.config;
    return {id,name,url,upMbps,downMbps,allowDownload,connectionId,activeTasks:this.tasks.size,version:'0.1.0'};
  }
  async init() {
    await mkdir(this.cache,{recursive:true}); await this.sink.init();
    // Interrupted transfers are deliberately re-downloaded; only sink-verified
    // completed chunks participate in resume.
    for (const name of await readdir(this.cache)) if (/^[a-zA-Z0-9_-]+\.part$/.test(name)) await unlink(join(this.cache,name));
  }
  async notify(event) {
    const data = {...event,nodeId:this.config.id};
    if (this.notifyCallback) { await this.notifyCallback(data); return; }
    if (!this.config.coordinator) return;
    try { await peerRequest(this.config,this.config.coordinator+'/api/events',{body:data}); }
    catch(e) { console.error('Event delivery deferred to sink reconciliation:',publicError(e)); }
  }
  validateTask(task, incoming = false) {
    identifier(task.jobId); identifier(task.attempt);
    invariant(Number.isInteger(task.index) && task.index >= 0,'Invalid chunk index');
    number(task.size,1,512*1024**3,'file size');
    invariant(Number.isSafeInteger(task.start) && Number.isSafeInteger(task.end) && task.start >= 0 && task.end >= task.start && task.end < task.size && task.end-task.start+1 <= MAX_CHUNK,'Invalid chunk range');
    invariant(Array.isArray(task.route) && task.route.length > 0 && task.route.length <= 16,'Invalid route');
    invariant(new Set(task.route.map(n => n.id)).size === task.route.length,'Route contains a loop');
    for (const n of task.route) { identifier(n.id); endpoint(n.url); }
    number(task.rateMbps,0.001,100000,'route rate');
    const step = incoming ? task.step : 0;
    invariant(Number.isInteger(step) && step >= 0 && step < task.route.length && task.route[step].id === this.config.id,'Chunk was sent to the wrong peer');
    if (!incoming) webURL(task.url);
    return step;
  }
  async handle(req,res,path) {
    if (!path.startsWith('/peer/')) return false;
    if (req.method === 'GET' && path === '/peer/info') { json(res,this.info()); return true; }
    const pull = /^\/peer\/offers\/([a-f0-9]{48})$/.exec(path);
    if (req.method === 'GET' && pull && this.config.pullTransfers) {
      const offer=this.offers.get(pull[1]);
      invariant(offer,'Transfer no longer available',404);
      const range=req.headers.range;
      const match=range===undefined ? null : /^bytes=(0|[1-9][0-9]*)-$/.exec(range);
      const start=match ? Number(match[1]) : 0;
      invariant(range===undefined || (match && start<offer.bytes),'Invalid resume offset',416);
      invariant(!offer.active || (match && !offer.retried),'Offer already requested',409);
      if (offer.active) {
        offer.retried=true;
        offer.active.abort();
      }
      const active=offer.active=new AbortController();
      const signal=AbortSignal.any([offer.signal,active.signal]);
      res.once('close',()=>active.abort());
      res.writeHead(match?206:200,{'content-length':offer.bytes-start,'cache-control':'no-store',
        ...(match?{'content-range':`bytes ${start}-${offer.bytes-1}/${offer.bytes}`}:{})});
      res.flushHeaders();
      await pipeline(Readable.from(offer.makeStream(start,signal)),res,{signal});
      return true;
    }
    if (req.method === 'POST' && path === '/peer/pull-probe' && this.config.pullTransfers) {
      const body=await jsonBody(req,2048);
      const bytes=number(body.bytes,65536,32*1024**2,'probe bytes');
      const signal=AbortSignal.timeout(25000);
      const probe={};
      const stream=await this.openOffer(body.source,body.offer,bytes,signal,body.cert,body.upMbps,probe);
      let received=0;
      for await (const chunk of stream) {
        received+=chunk.length;
        invariant(received<=bytes,'Probe too large');
        await this.download.take(chunk.length,signal);
      }
      json(res,{bytes:received,...probe});
      return true;
    }
    if (req.method === 'POST' && path === '/peer/probe') {
      let bytes=0; const start=performance.now(), signal=AbortSignal.timeout(20000);
      for await (const chunk of req) { bytes+=chunk.length; invariant(bytes <= 32*1024**2,'Probe too large',413); await this.download.take(chunk.length,signal); }
      json(res,{bytes,ms:performance.now()-start}); return true;
    }
    if (req.method === 'POST' && path === '/peer/measure') {
      const body=await jsonBody(req); const target=endpoint(body.target), bytes=number(body.bytes || 2*1024**2,65536,32*1024**2,'probe bytes');
      const measurement=await this.measurePeer(target,bytes); json(res,measurement); return true;
    }
    if (req.method === 'POST' && path === '/peer/measure-source') {
      const body=await jsonBody(req), signal=AbortSignal.timeout(30000);
      const source=await inspectOrigin(body.url,signal);
      json(res,await measureOrigin(source,number(body.bytes || 2*1024**2,65536,32*1024**2,'probe bytes'),this.download,signal)); return true;
    }
    if (req.method === 'POST' && path === '/peer/settings') {
      const body=await jsonBody(req);
      if (body.upMbps !== undefined) this.config.upMbps=number(body.upMbps,0.01,100000,'uplink');
      if (body.downMbps !== undefined) this.config.downMbps=number(body.downMbps,0.01,100000,'downlink');
      if (body.allowDownload !== undefined) this.config.allowDownload=!!body.allowDownload;
      this.upload.mbps=this.config.upMbps; this.download.mbps=this.config.downMbps;
      json(res,this.info()); return true;
    }
    if (req.method === 'POST' && path === '/peer/tasks') {
      const task=await jsonBody(req); this.validateTask(task);
      invariant(this.config.allowDownload !== false,'Origin downloads are disabled on this peer',409);
      invariant(this.tasks.size < 4,'Peer is busy',429);
      invariant(!this.tasks.has(task.attempt),'Task already exists',409);
      const abort=new AbortController(); this.tasks.set(task.attempt,{abort,task});
      this.execute(task,abort.signal).catch(e => console.error('Task failed:',publicError(e))).finally(() => this.tasks.delete(task.attempt));
      json(res,{accepted:true},202); return true;
    }
    const cancelMatch=/^\/peer\/tasks\/([a-zA-Z0-9_-]+)\/cancel$/.exec(path);
    if (req.method === 'POST' && cancelMatch) { this.tasks.get(cancelMatch[1])?.abort.abort(); json(res,{ok:true}); return true; }
    if (req.method === 'POST' && path === '/peer/chunks') {
      let manifest;
      try { manifest=JSON.parse(Buffer.from(req.headers['x-ictp-manifest'] || '','base64url').toString()); }
      catch { throw Object.assign(new Error('Invalid chunk manifest'),{status:400}); }
      const step=this.validateTask(manifest,true);
      invariant(/^[a-f0-9]{64}$/.test(manifest.sha256),'Invalid chunk checksum');
      const timeout=Math.min(86400000,Math.max(180000,(manifest.end-manifest.start+1)*8/(manifest.rateMbps*1000)*4+60000));
      const path=join(this.cache,randomUUID()+'.part'), signal=AbortSignal.timeout(Math.ceil(timeout));
      try {
        const bytes=manifest.end-manifest.start+1;
        const offer=req.headers['x-ictp-offer'];
        if (offer) invariant(this.config.pullTransfers && step>0,'Unsupported transfer');
        const stream=offer?await this.openOffer(manifest.route[step-1].url,offer,bytes,signal,
          req.headers['x-ictp-quic-cert'],Math.min(Number(req.headers['x-ictp-up'])||Infinity,manifest.rateMbps)):req;
        const sha256=await this.receiveFile(stream,path,bytes,signal);
        invariant(sha256 === manifest.sha256,'Chunk checksum mismatch',422);
        const receipt=await this.deliver(manifest,path,sha256,step,signal); json(res,receipt);
      } finally { await unlink(path).catch(() => {}); }
      return true;
    }
    if (req.method === 'POST' && path === '/peer/jobs') { json(res,await this.sink.prepare(await jsonBody(req))); return true; }
    const jobMatch=/^\/peer\/jobs\/([a-zA-Z0-9_-]+)(?:\/(authorize|cancel))?$/.exec(path);
    if (jobMatch) {
      const [,id,operation]=jobMatch;
      if (req.method === 'GET' && !operation) { const job=this.sink.jobs[id]; invariant(job,'Unknown sink job',404); json(res,this.sink.summary(job)); return true; }
      if (req.method === 'POST' && operation === 'authorize') { const body=await jsonBody(req); json(res,this.sink.authorize(id,body.index,body.attempt)); return true; }
      if (req.method === 'POST' && operation === 'cancel') { json(res,await this.sink.cancel(id)); return true; }
    }
    throw Object.assign(new Error('Unknown peer endpoint'),{status:404});
  }
  // EasyTier's proxy can deliver large HTTP responses much faster than large
  // request bodies. The sender still schedules each hop and waits for its receipt.
  async withOffer(makeStream,bytes,signal,send) {
    const key=randomBytes(24).toString('hex');
    const offer={makeStream,bytes,signal};
    this.offers.set(key,offer);
    try { return await send(key); }
    finally { this.offers.delete(key);offer.active?.abort(); }
  }
  async openOffer(source,key,bytes,signal,cert,upMbps,probe) {
    invariant(typeof key==='string' && /^[a-f0-9]{48}$/.test(key),'Invalid transfer');
    const url=endpoint(source);
    invariant(url!==this.config.url,'Cannot pull from the same node');
    const fetchPart=async(mode,offset,partSignal,retry=false)=>{
      const response=await this.config.peerFetch(url+'/peer/offers/'+key,{
        headers:{authorization:`Bearer ${this.config.token}`,...(retry?{range:`bytes=${offset}-`}:{})},
        signal:partSignal,
      },mode==='quic'?cert:undefined);
      const valid=retry ? response.status===206 &&
        response.headers.get('content-range')===`bytes ${offset}-${bytes-1}/${bytes}` : response.status===200;
      if (!valid || !response.body || Number(response.headers.get('content-length'))!==bytes-offset) {
        await response.body?.cancel().catch(()=>{});
        throw Object.assign(Error('Missing or incomplete transfer'),{status:502,nonRetryable:true});
      }
      return response.body;
    };
    if (!cert || !this.config.adaptive?.cert()) return fetchPart('tcp',0,signal);
    const rate=Math.min(this.download.mbps,upMbps>0?upMbps:Infinity);
    return this.config.adaptive.pull({origin:url,cert,bytes,rate,signal,fetchPart,probe});
  }
  async measurePeer(target,bytes) {
    const block=randomBytes(Math.min(65536,bytes)), signal=AbortSignal.timeout(30000), start=performance.now(), self=this;
    async function* payload(offset=0,partSignal=signal) {
      for (let remaining=bytes-offset;remaining>0;) {
        const pos=(bytes-remaining)%block.length;
        const chunk=block.subarray(pos,Math.min(pos+remaining,block.length)); await self.upload.take(chunk.length,partSignal); remaining-=chunk.length; yield chunk;
      }
    }
    let data;
    if (this.config.pullTransfers) {
      data=await this.withOffer(payload,bytes,signal,offer=>
        peerRequest(this.config,target+'/peer/pull-probe',{body:{source:this.config.url,offer,bytes,cert:this.config.adaptive?.cert(),upMbps:this.upload.mbps},signal,timeout:30000}));
    } else {
      const response=await this.config.peerFetch(target+'/peer/probe',{method:'POST',headers:{authorization:`Bearer ${this.config.token}`,'content-length':String(bytes)},body:Readable.from(payload()),duplex:'half',signal});
      invariant(response.ok,`Probe failed: ${response.status}`,502);
      data=await response.json();
    }
    invariant(data.bytes === bytes,'Incomplete probe');
    const ms=Math.max(1,performance.now()-start);
    const effective=data.tailBytes>=131072 && data.tailBytes<=bytes && data.tailMs>0 && data.tailMs<=ms
      ? data.tailBytes*8/(data.tailMs*1000) : bytes*8/(ms*1000);
    return {mbps:Math.min(this.upload.mbps,effective),ms,bytes,measuredAt:Date.now()};
  }
  async receiveFile(stream,path,expected,signal) {
    const file=await open(path,'wx'), hash=createHash('sha256'); let received=0;
    try {
      for await (const data of stream) {
        signal.throwIfAborted(); invariant(received+data.length <= expected,'Chunk exceeds expected size',413);
        await this.download.take(data.length,signal); hash.update(data); await writeAll(file,data,received); received+=data.length;
      }
      invariant(received === expected,'Truncated chunk',422);
      return hash.digest('hex');
    } finally { await file.close(); }
  }
  async execute(task,signal) {
    const path=join(this.cache,task.attempt+'.part');
    let phase='origin';
    try {
      const timeout=Math.ceil(Math.min(86400000,Math.max(120000,(task.end-task.start+1)*8/(task.rateMbps*1000)*4+60000)));
      const begin=performance.now(); const response=await fetchRange(task,AbortSignal.any([signal,AbortSignal.timeout(timeout)]));
      const sha256=await this.receiveFile(response.body,path,task.end-task.start+1,signal);
      const sourceMs=performance.now()-begin;
      phase='route';const result=await this.deliver(task,path,sha256,0,signal);
      await this.notify({kind:'task-complete',jobId:task.jobId,index:task.index,attempt:task.attempt,sourceMbps:(task.end-task.start+1)*8/(Math.max(1,sourceMs)*1000),hops:result.hops || []});
    } catch(e) {
      await this.notify({kind:'task-failed',jobId:task.jobId,index:task.index,attempt:task.attempt,error:publicError(e),failedLink:e.failedLink,originFailed:phase==='origin'});
    } finally { await unlink(path).catch(() => {}); }
  }
  async deliver(task,path,sha256,step,signal) {
    if (step === task.route.length-1) { await this.sink.accept(task,path,sha256); return {hops:[]}; }
    const next=task.route[step+1], key=task.route.map(n => n.id).join('>')+':'+step;
    let routeGate=this.routeGates.get(key);
    if (!routeGate) { routeGate=new RateGate(task.rateMbps); this.routeGates.set(key,routeGate); }
    routeGate.mbps=task.rateMbps;
    const self=this, begin=performance.now(), bytes=task.end-task.start+1;
    async function* payload(offset=0,partSignal=signal) {
      for await (const chunk of createReadStream(path,{start:offset,highWaterMark:65536,signal:partSignal})) {
        await Promise.all([self.upload.take(chunk.length,partSignal),routeGate.take(chunk.length,partSignal)]); yield chunk;
      }
    }
    const manifest={...task,step:step+1,sha256};
    const timeout=Math.ceil(Math.min(86400000,Math.max(180000,bytes*8/(task.rateMbps*1000)*4+60000)));
    const transferSignal=AbortSignal.any([signal,AbortSignal.timeout(timeout)]);
    const headers={authorization:`Bearer ${this.config.token}`,'x-ictp-manifest':Buffer.from(JSON.stringify(manifest)).toString('base64url')};
    let response;
    try {
      if(this.config.pullTransfers) {
        const cert=this.config.adaptive?.cert();
        if (cert) {
          headers['x-ictp-quic-cert']=cert;
          headers['x-ictp-up']=String(this.upload.mbps);
        }
        response=await this.withOffer(payload,bytes,transferSignal,offer=>
          this.config.peerFetch(next.url+'/peer/chunks',{method:'POST',headers:{...headers,'x-ictp-offer':offer},signal:transferSignal}));
      } else {
        response=await this.config.peerFetch(next.url+'/peer/chunks',{
          method:'POST',headers:{...headers,'content-length':String(bytes)},
          body:Readable.from(payload()),duplex:'half',signal:transferSignal,
        });
      }
    } catch(e) {e.failedLink ||= {from:this.config.id,to:next.id};throw e;}
    if (!response.ok) {
      const error=await response.json().catch(() => ({}));
      throw Object.assign(new Error(`Chunk delivery failed: ${response.status} ${error.error || ''}`),{failedLink:error.failedLink || (response.status>=500 ? {from:this.config.id,to:next.id}:undefined)});
    }
    const receipt=await response.json(), ms=Math.max(1,performance.now()-begin);
    return {hops:[{from:this.config.id,to:next.id,mbps:bytes*8/(ms*1000),plannedMbps:task.rateMbps,bytes,ms},...(receipt.hops || [])]};
  }
  async stop() { for (const {abort} of this.tasks.values()) abort.abort(); }
}
