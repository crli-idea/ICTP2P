// Download policy is local to each receiver, keyed by the previous hop.
export class AdaptiveTransfers {
  constructor(cert, status) {
    this.cert = cert;
    this.status = status;
    this.routes = new Map();
    this.sampleAt = 0;
  }
  snapshot() {
    return Array.from(this.routes.values(), ({ip, mode, reason, switches, resumed, quicBytes, tcpBytes}) =>
      ({ip, mode, reason, switches, resumed, quicBytes, tcpBytes}));
  }
  async choose(origin, cert) {
    const now = Date.now();
    const ip = new URL(origin).hostname;
    let r = this.routes.get(origin);
    if (!r || r.cert !== cert) {
      r = {ip, cert, mode:'tcp', reason:'stable', switches:0, resumed:0, tcpBytes:0, quicBytes:0, until:0};
      if (this.routes.size >= 256) this.routes.delete(this.routes.keys().next().value);
      this.routes.set(origin,r);
    }
    if (now - this.sampleAt > 4000) {
      this.sampleAt = now;
      this.sample = Promise.resolve().then(()=>this.status()).catch(()=>null);
    }
    const peer = (await this.sample)?.peers.find(p=>p.ip===ip);
    // On stream tunnels both inner protocols queue behind the same blocked
    // bytes. Give the outer stream time to recover before opening a new flow.
    if (peer?.direct && peer.transport)
      r.streamTunnel=['ws','wss','tcp'].includes(peer.transport.toLowerCase());
    if (Date.now() >= r.until) {
      const loss = peer?.direct ? parseFloat(peer.loss) : NaN;
      if (loss >= 1) this.change(r,'quic','loss');
      else if (loss < 0.5 || !Number.isFinite(loss)) this.change(r,'tcp','stable');
    }
    return r;
  }
  change(r, mode, reason, offset=0) {
    if (mode === r.mode) return;
    r.mode=mode;
    r.reason=reason;
    r.switches++;
    r.resumed=offset;
    r.until=Date.now()+(reason==='stable'?0:30000);
  }

  // At most one failover for a single offer. Don't count consumer backpressure
  // (disk writes or a user-configured download limit) as network idle time.
  async *pull({origin, cert, bytes, rate, signal, fetchPart, probe}) {
    const r=await this.choose(origin,cert);
    let offset=0, mode=r.mode;
    for (let attempt=0;attempt<2;attempt++) {
      signal.throwIfAborted();
      const started=performance.now(),base=offset;
      const ctrl=new AbortController();
      const combined=AbortSignal.any([signal,ctrl.signal]);
      const grace=r.streamTunnel && mode==='tcp';
      const idle=Math.max(grace?4000:1600,rate>0?Math.ceil(2*65536*8/(rate*1000))+400:0);
      let timer,reader,waited=0,windowStart=offset,reason;
      const watch=(ms)=>{
        clearTimeout(timer);
        if (!attempt) timer=setTimeout(()=>ctrl.abort(),ms);
      };

      try {
        watch(idle);
        const body=await fetchPart(mode,offset,combined,attempt===1);
        clearTimeout(timer);
        reader=body.getReader();
        while (offset<bytes) {
          const start=performance.now();
          watch(idle);
          const {done,value}=await reader.read();
          clearTimeout(timer);
          waited+=performance.now()-start;
          if (done) throw Error('Truncated transfer');
          if (offset+value.byteLength>bytes)
            throw Object.assign(Error('Oversized transfer'),{nonRetryable:true});
          offset+=value.byteLength;
          r[mode+'Bytes']+=value.byteLength;
          yield value;
          if (!attempt && mode==='tcp' && offset<bytes && waited>=(grace?4000:1400)) {
            const mbps=(offset-windowStart)*8/(1000*waited);
            if (mbps<Math.min(0.65,rate*0.4)) {
              reason='slow';
              throw Error('Slow transfer');
            }
            waited=0;
            windowStart=offset;
          }
        }
        // Do not permanently rate-limit the new path using the failed path's stall.
        if (probe && attempt && bytes-base>=131072) {
          probe.tailBytes=bytes-base;
          probe.tailMs=Math.max(1,performance.now()-started);
        }
        return;
      } catch (error) {
        if (attempt || signal.aborted || error.nonRetryable) throw error;
        const next=mode==='tcp'?'quic':'tcp';
        if (r.mode===mode) this.change(r,next,reason || (ctrl.signal.aborted?'stall':'disconnect'),offset);
        mode=next;
      } finally {
        clearTimeout(timer);
        if (offset<bytes) {
          ctrl.abort();
          await reader?.cancel().catch(()=>{});
        }
        reader?.releaseLock();
      }
    }
  }
}
