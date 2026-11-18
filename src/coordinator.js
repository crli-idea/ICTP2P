import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { endpoint, identifier, invariant, json, jsonBody, loadJSON, MAX_CHUNK, number, publicError, request, Store, webURL } from './common.js';
import { inspectOrigin } from './origin.js';
import { planNetwork } from './planner.js';

export class Coordinator {
  constructor(config) {
    this.config=config; this.nodes={}; this.links={}; this.linkSettings={}; this.sources={}; this.jobs=[]; this.inflight=new Map(); this.routeUsage=new Map();
    this.store=new Store(join(config.dataDir,'coordinator.json')); this.measurement={running:false,done:0,total:0}; this.busy=false; this.stopping=false;
  }
  async init(peer) {
    this.peer=peer;
    const state=await loadJSON(this.store.path,{});
    this.nodes=state.nodes || {}; this.links=state.links || {}; this.linkSettings=state.linkSettings || {}; this.sources=state.sources || {}; this.jobs=state.jobs || [];
    for (const node of Object.values(this.nodes)) node.lastSeen=0;
    this.nodes[peer.config.id]={...peer.info(),enabled:true,lastSeen:Date.now()};
    for (const job of this.jobs) {
      for (const chunk of job.chunks) if (chunk.status === 'active') { chunk.status='pending'; delete chunk.attempt; }
      if (!['complete','cancelled','failed'].includes(job.status)) {
        job.status='queued';
        try { await this.reconcile(job); } catch(e) { job.error=publicError(e); }
      }
    }
    await this.save(); this.timer=setInterval(() => this.tick().catch(e => console.error('Scheduler:',publicError(e))),400); this.timer.unref();
    this.reconcileTimer=setInterval(() => this.reconcileActive().catch(e => console.error('Reconcile:',publicError(e))),10000); this.reconcileTimer.unref();
    // Refresh stale capacities while idle. Active transfers provide actual
    // goodput telemetry; avoid confusing a busy-link probe with its capacity.
    this.refreshTimer=setInterval(() => {
      if (!this.measurement.running && !this.jobs.some(j => ['running','measuring','verifying'].includes(j.status)) && Object.values(this.links).some(l => Date.now()-l.measuredAt > 180000)) {
        this.measure({}).catch(e => console.error('Refresh:',publicError(e)));
      }
    },30000); this.refreshTimer.unref();
  }
  save() { return this.store.save({nodes:this.nodes,links:this.links,linkSettings:this.linkSettings,sources:this.sources,jobs:this.jobs}); }
  aliveNodes() {
    this.nodes[this.config.id]={...this.nodes[this.config.id],...this.peer.info(),lastSeen:Date.now()};
    return Object.values(this.nodes).map(n => ({...n,online:n.id === this.config.id || Date.now()-n.lastSeen < 20000}));
  }
  plan(sinkId,url) {
    const links=Object.values(this.links).map(l => {
      const setting=this.linkSettings[`${l.from}>${l.to}`] || {};
      return {...l,mbps:setting.enabled === false || l.retryAt>Date.now() ? 0:Math.min(l.mbps,setting.limitMbps ?? Infinity)};
    });
    return planNetwork({nodes:this.aliveNodes(),links,sourceRates:Object.fromEntries(Object.entries(this.sources[url] || {}).map(([id,m]) => [id,m.retryAt>Date.now() ? 0:m.mbps])),sinkId});
  }
  state(sinkId,url) {
    return {version:'0.1.0',homeId:this.config.id,nodes:this.aliveNodes(),links:Object.values(this.links),linkSettings:this.linkSettings,sources:this.sources,measurement:this.measurement,
      preview:this.plan(sinkId || this.config.id,url || this.jobs.at(-1)?.url || ''),
      jobs:this.jobs.map(({chunks,...job}) => ({...job,completedChunks:chunks.filter(c => c.status === 'done').length,totalChunks:chunks.length,receivedBytes:chunks.filter(c => c.status === 'done').reduce((s,c) => s+c.bytes,0),activeChunks:chunks.filter(c => c.status === 'active').length})),now:Date.now()};
  }
  async register(info) {
    identifier(info.id); invariant(info.id !== this.config.id,'Cannot overwrite the coordinator peer');
    invariant(typeof info.name === 'string' && info.name.length <= 80,'Invalid peer name');
    endpoint(info.url); number(info.upMbps,0.01,100000,'uplink'); number(info.downMbps,0.01,100000,'downlink');
    invariant(this.nodes[info.id] || Object.keys(this.nodes).length < 64,'Maximum 64 peers supported');
    const previous=this.nodes[info.id];
    invariant(!previous || previous.url === info.url || Date.now()-previous.lastSeen > 20000,'Peer ID already registered at another URL',409);
    this.nodes[info.id]={id:info.id,name:info.name,url:info.url,upMbps:info.upMbps,downMbps:info.downMbps,allowDownload:info.allowDownload !== false,activeTasks:info.activeTasks || 0,enabled:previous?.enabled !== false,lastSeen:Date.now()};
    await this.save(); return {ok:true,homeId:this.config.id};
  }
  async measure({sourceUrl,bytes=2*1024**2} = {}) {
    if (this.measurement.running) { await this.measurePromise; if (!sourceUrl || this.sources[sourceUrl]) return this.measurement; }
    if (sourceUrl) sourceUrl=webURL(sourceUrl);
    number(bytes,65536,32*1024**2,'probe bytes');
    const nodes=this.aliveNodes().filter(n => n.online && n.enabled !== false), pairs=[];
    for (const from of nodes) for (const to of nodes) if (from.id !== to.id) pairs.push([from,to]);
    const downloaders=sourceUrl ? nodes.filter(n => n.allowDownload !== false) : [];
    this.measurement={running:true,done:0,total:pairs.length+downloaders.length,pairCount:pairs.length,current:'',startedAt:Date.now(),errors:[]};
    this.measurePromise=(async () => {
      try {
        for (const [from,to] of pairs) {
          if (this.stopping) break;
          this.measurement.current=`${from.name} → ${to.name}`;
          try {
            const m=await request(from.url+'/peer/measure',this.config.token,{body:{target:to.url,bytes},timeout:35000});
            this.links[`${from.id}>${to.id}`]={from:from.id,to:to.id,...m};
          } catch(e) {
            const error=publicError(e); this.links[`${from.id}>${to.id}`]={from:from.id,to:to.id,mbps:0,measuredAt:Date.now(),error};
            this.measurement.errors.push({from:from.id,to:to.id,error});
          }
          this.measurement.done++;
        }
        if (sourceUrl) this.sources[sourceUrl] ||= {};
        for (const n of downloaders) {
          if (this.stopping) break;
          this.measurement.current=`下载源 → ${n.name}`;
          try { this.sources[sourceUrl][n.id]=await request(n.url+'/peer/measure-source',this.config.token,{body:{url:sourceUrl,bytes},timeout:35000}); }
          catch(e) { this.sources[sourceUrl][n.id]={mbps:0,error:publicError(e),measuredAt:Date.now()}; this.measurement.errors.push({node:n.id,error:publicError(e)}); }
          this.measurement.done++;
        }
      } finally { this.measurement.running=false; this.measurement.current=''; this.measurement.finishedAt=Date.now(); await this.save(); }
      return this.measurement;
    })();
    return this.measurePromise;
  }
  async createJob(body) {
    const url=webURL(body.url), sinkId=identifier(body.sinkId || this.config.id), sink=this.nodes[sinkId]; invariant(sink,'Unknown aggregation peer');
    const source=await inspectOrigin(url);
    const chunkSize=body.chunkSize || 4*1024**2; number(chunkSize,65536,MAX_CHUNK,'chunk size'); invariant(Number.isInteger(chunkSize),'Chunk size must be an integer');
    invariant(Math.ceil(source.size/chunkSize) <= 65536,'File has too many chunks; increase chunk size');
    let filename=body.filename;
    if (!filename) { try { filename=decodeURIComponent(new URL(url).pathname.split('/').pop() || 'download.bin'); } catch { filename='download.bin'; } }
    filename=String(filename).replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').replace(/[. ]+$/,'').slice(0,120) || 'download.bin';
    const id=randomUUID(), expectedSha256=body.expectedSha256?.trim().toLowerCase() || undefined;
    const job={id,...source,filename,sinkId,chunkSize,expectedSha256,status:'queued',createdAt:Date.now(),chunks:Array.from({length:Math.ceil(source.size/chunkSize)},(_,i) => ({index:i,status:'pending',bytes:Math.min(chunkSize,source.size-i*chunkSize),tries:0})),plan:{routes:[],links:[],rateMbps:0}};
    await request(sink.url+'/peer/jobs',this.config.token,{body:{id,url,size:job.size,filename,chunkSize,expectedSha256},timeout:30000});
    this.jobs.push(job); await this.save();
    const nodes=this.aliveNodes().filter(n => n.online && n.enabled !== false);
    const missing=nodes.some(n => n.allowDownload !== false && !this.sources[url]?.[n.id]) || nodes.some(a => nodes.some(b => a.id !== b.id && !this.links[`${a.id}>${b.id}`]));
    if (missing) {
      job.status='measuring';
      this.measure({sourceUrl:url,bytes:body.probeBytes || 2*1024**2}).catch(e => {job.error=publicError(e);}).finally(() => {if (job.status === 'measuring') job.status='queued'; this.save().catch(console.error);});
    }
    return {id,status:job.status};
  }
  async reconcile(job) {
    const sink=this.nodes[job.sinkId]; if (!sink) return;
    const state=await request(sink.url+`/peer/jobs/${job.id}`,this.config.token,{timeout:10000});
    for (const [index,done] of Object.entries(state.done)) {
      const chunk=job.chunks[Number(index)]; if (chunk) {chunk.status='done';chunk.sha256=done.sha256;this.release(chunk.attempt);}
    }
    if (state.status === 'complete') { job.status='complete';job.sha256=state.sha256;job.outputPath=state.outputPath;job.finishedAt ||= Date.now(); }
    else if (state.status === 'failed' || state.status === 'cancelled') {job.status=state.status;job.error=state.error;}
    else if (state.status === 'verifying') job.status='verifying';
  }
  async reconcileActive() {
    for (const job of this.jobs.filter(j => !['complete','failed','cancelled'].includes(j.status))) {
      try { await this.reconcile(job); } catch(e) { job.error=publicError(e); }
    }
    await this.save();
  }
  release(attempt) { if (attempt) this.inflight.delete(attempt); }
  async event(event) {
    const job=this.jobs.find(j => j.id === event.jobId); if (!job || ['complete','cancelled','failed'].includes(job.status)) return;
    const chunk=job.chunks[event.index];
    if (event.kind === 'chunk-complete' && event.nodeId === job.sinkId && chunk?.attempt === event.attempt) {
      chunk.status='done';chunk.sha256=event.sha256;this.release(event.attempt);job.error=null;
      if (job.chunks.every(c => c.status === 'done')) job.status='verifying';
    }
    if (event.kind === 'job-complete' && event.nodeId === job.sinkId) {job.status='complete';job.sha256=event.sha256;job.outputPath=event.outputPath;job.finishedAt=Date.now();}
    if (event.kind === 'job-failed' && event.nodeId === job.sinkId) {job.status='failed';job.error=event.error;}
    if (event.kind === 'task-failed' && chunk?.attempt === event.attempt && chunk.status !== 'done') {
      const link=event.failedLink && this.links[`${event.failedLink.from}>${event.failedLink.to}`];
      if (link && chunk.route?.some((id,i) => id===link.from && chunk.route[i+1]===link.to)) {link.retryAt=Date.now()+30000;link.lastTransferError=event.error;}
      if (event.originFailed && this.sources[job.url]?.[chunk.route?.[0]]) this.sources[job.url][chunk.route[0]].retryAt=Date.now()+10000;
      this.release(event.attempt);chunk.status='pending';chunk.retryAt=Date.now()+2000;chunk.error=event.error;job.error=event.error;
      if (chunk.tries >= 5) {job.status='failed';job.error=`文件块 ${chunk.index} 重试 5 次失败：${event.error}`;}
    }
    if (event.kind === 'task-complete') {
      this.release(event.attempt);
      if (Number.isFinite(event.sourceMbps) && event.sourceMbps > 0 && this.sources[job.url]?.[event.nodeId]) {
        const old=this.sources[job.url][event.nodeId];old.observedMbps=event.sourceMbps;
      }
      for (const hop of event.hops || []) {const link=this.links[`${hop.from}>${hop.to}`];if (link) {link.observedMbps=hop.mbps;link.observedAt=Date.now();}}
    }
    await this.save();
  }
  async tick() {
    if (this.busy || this.stopping) return; this.busy=true;
    try {
      for (const [attempt,active] of this.inflight) if (Date.now() > active.deadline) {
        const job=this.jobs.find(j => j.id === active.jobId), chunk=job?.chunks[active.index];
        if (chunk?.status === 'active') await this.event({kind:'task-failed',jobId:job.id,index:chunk.index,attempt,error:'Transfer lease expired'});
        this.inflight.delete(attempt);
      }
      // One active file at a time keeps measured per-node budgets meaningful.
      const job=this.jobs.find(j => ['queued','running','waiting'].includes(j.status)); if (!job) return;
      job.plan=this.plan(job.sinkId,job.url);
      if (!job.plan.routes.length) {job.status='waiting';job.error='没有可用传输路径，请检查在线节点并重新测速。';return;}
      job.status='running';
      for (let launched=0;!this.stopping && launched<8 && this.inflight.size<8;launched++) {
        const chunk=job.chunks.find(c => c.status === 'pending' && (!c.retryAt || Date.now() >= c.retryAt)); if (!chunk) break;
        const candidates=job.plan.routes.filter(r => r.path.length <= 16 && [...this.inflight.values()].filter(a => a.origin === r.path[0]).length < 2);
        if (!candidates.length) break;
        candidates.sort((a,b) => ((this.routeUsage.get(job.id+a.id) || 0)+chunk.bytes)/a.mbps - ((this.routeUsage.get(job.id+b.id) || 0)+chunk.bytes)/b.mbps);
        const route=candidates[0]; const attempt=randomUUID();
        chunk.status='active';chunk.attempt=attempt;chunk.tries++;chunk.route=route.path;
        const deadline=Date.now()+Math.max(60000,chunk.bytes*8/(route.mbps*1000)*10+30000);
        this.inflight.set(attempt,{jobId:job.id,index:chunk.index,origin:route.path[0],deadline});
        this.routeUsage.set(job.id+route.id,(this.routeUsage.get(job.id+route.id) || 0)+chunk.bytes);
        const task={jobId:job.id,index:chunk.index,attempt,url:job.url,size:job.size,etag:job.etag,lastModified:job.lastModified,start:chunk.index*job.chunkSize,end:chunk.index*job.chunkSize+chunk.bytes-1,route:route.path.map(id => ({id,url:this.nodes[id].url})),rateMbps:Math.max(0.001,route.mbps)};
        try {
          const auth=await request(this.nodes[job.sinkId].url+`/peer/jobs/${job.id}/authorize`,this.config.token,{body:{index:chunk.index,attempt}});
          if (auth.done) { await this.reconcile(job);this.release(attempt);continue; }
          await request(this.nodes[route.path[0]].url+'/peer/tasks',this.config.token,{body:task});
        } catch(e) { await this.event({kind:'task-failed',jobId:job.id,index:chunk.index,attempt,error:publicError(e),originFailed:true}); }
      }
      await this.save();
    } finally {this.busy=false;}
  }
  async cancel(job) {
    job.status='cancelled';
    for (const [attempt,a] of this.inflight) if (a.jobId === job.id) {
      request(this.nodes[a.origin].url+`/peer/tasks/${attempt}/cancel`,this.config.token,{body:{}}).catch(() => {});this.inflight.delete(attempt);
    }
    await request(this.nodes[job.sinkId].url+`/peer/jobs/${job.id}/cancel`,this.config.token,{body:{}});await this.save();return {ok:true};
  }
  async handle(req,res,path,search) {
    if (!path.startsWith('/api/')) return false;
    if (req.method === 'GET' && path === '/api/state') {json(res,this.state(search.get('sink'),search.get('source')));return true;}
    if (req.method === 'POST' && path === '/api/register') {json(res,await this.register(await jsonBody(req)));return true;}
    if (req.method === 'POST' && path === '/api/events') {await this.event(await jsonBody(req));json(res,{ok:true});return true;}
    if (req.method === 'POST' && path === '/api/nodes') {
      const body=await jsonBody(req), url=endpoint(body.url);const info=await request(url+'/peer/info',this.config.token);invariant(endpoint(info.url) === url,'Peer advertised URL differs from the supplied URL');json(res,await this.register(info));return true;
    }
    const nodeMatch=/^\/api\/nodes\/([a-zA-Z0-9_-]+)$/.exec(path);
    if (req.method === 'PATCH' && nodeMatch) {
      const node=this.nodes[nodeMatch[1]];invariant(node,'Unknown peer',404);const body=await jsonBody(req);
      const settings={};for (const k of ['upMbps','downMbps','allowDownload']) if (body[k] !== undefined) settings[k]=body[k];
      if (Object.keys(settings).length) {const updated=await request(node.url+'/peer/settings',this.config.token,{body:settings});Object.assign(node,updated);}
      if (body.enabled !== undefined) node.enabled=!!body.enabled;await this.save();json(res,{ok:true});return true;
    }
    if (req.method === 'POST' && path === '/api/measure') {
      const body=await jsonBody(req);invariant(!this.measurement.running,'Measurement is already running',409);
      if (body.sourceUrl) webURL(body.sourceUrl);if (body.bytes !== undefined) number(body.bytes,65536,32*1024**2,'probe bytes');
      this.measure(body).catch(e => console.error('Measurement:',publicError(e)));json(res,{accepted:true},202);return true;
    }
    if (req.method === 'PATCH' && path === '/api/links') {
      const body=await jsonBody(req);identifier(body.from);identifier(body.to);
      invariant(body.from !== body.to && this.nodes[body.from] && this.nodes[body.to],'Invalid directed link');
      const setting={enabled:body.enabled !== false};
      if (body.limitMbps !== undefined && body.limitMbps !== null) setting.limitMbps=number(body.limitMbps,0,100000,'link limit');
      this.linkSettings[`${body.from}>${body.to}`]=setting;await this.save();json(res,{ok:true});return true;
    }
    if (req.method === 'POST' && path === '/api/jobs') {json(res,await this.createJob(await jsonBody(req)),201);return true;}
    const cancelMatch=/^\/api\/jobs\/([a-zA-Z0-9_-]+)\/cancel$/.exec(path);
    if (req.method === 'POST' && cancelMatch) {const job=this.jobs.find(j => j.id === cancelMatch[1]);invariant(job,'Unknown job',404);invariant(!['complete','failed','cancelled'].includes(job.status),'Job already finished',409);json(res,await this.cancel(job));return true;}
    throw Object.assign(new Error('Unknown API endpoint'),{status:404});
  }
  async stop() {
    this.stopping=true;clearInterval(this.timer);clearInterval(this.reconcileTimer);clearInterval(this.refreshTimer);
    for (const [attempt,a] of this.inflight) await request(this.nodes[a.origin].url+`/peer/tasks/${attempt}/cancel`,this.config.token,{body:{},timeout:1000}).catch(() => {});
    await this.save();
  }
}
