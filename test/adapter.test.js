import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {startQuic} from '../src/quic-adapter.js';

const binary=process.env.ICTP_TEST_QUIC;
test('loopback QUIC requires the advertised certificate and carries simultaneous streams',
     {skip: !binary, timeout:15000},async t=>{
  let hits=0;
  async function start() {
    const gate=createServer((req,res)=>{hits++;res.end(req.url)});
    gate.listen(0,'127.0.0.1');
    await once(gate,'listening');
    const port=gate.address().port;
    t.after(()=>{gate.closeAllConnections();gate.close()});
    const adapter=await startQuic(binary,port,()=>{});
    t.after(()=>adapter.close());
    return {...adapter,port};
  }
  const a=await start(),b=await start();
  const wrong=await a.connect(b.port,a.cert);
  await assert.rejects(fetch(wrong+'/wrong',{signal:AbortSignal.timeout(6000)}),/fetch failed/);
  assert.equal(hits,0);
  const ok=await a.connect(b.port,b.cert);
  await Promise.all(Array.from({length:4},async(_,n)=>{
    const res=await fetch(ok+'/'+n,{signal:AbortSignal.timeout(4000)});
    assert.equal(await res.text(),'/'+n);
  }));
  assert.equal(hits,4);
});
