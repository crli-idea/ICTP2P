import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AdaptiveTransfers} from '../src/adaptive.js';
import {startRuntime} from '../src/runtime.js';
import {Peer} from '../src/peer.js';

const origin='http://10.203.1.2:8787', cert='remote';
const policy=(loss='0%')=>new AdaptiveTransfers(()=> 'local',async()=>({
  peers:[{ip:'10.203.1.2',direct:true,loss}]}));
const collect=async stream=>{
  const out=[];
  for await(const chunk of stream) out.push(chunk);
  return Buffer.concat(out).toString();
};
function receiver(peerFetch,adaptive=policy()){
  return new Peer({dataDir:tmpdir(),url:'http://10.203.1.1:8787',downMbps:10,
    token:'test-download-local-only',peerFetch,adaptive});
}
const key='a'.repeat(48);
test('a short stall stays on a stream tunnel but resumes over QUIC on UDP',async()=>{
  await Promise.all(['ws','udp'].map(async transport=>{
    const adaptive=new AdaptiveTransfers(()=> 'local',async()=>({
      peers:[{ip:'10.203.1.2',direct:true,loss:'0.0%',transport}]
    }));
    const calls=[];
    const fetchPart=async(mode,offset,signal)=>{
      calls.push([mode,offset]);
      if(mode==='quic')return new Response('bc').body;
      return new ReadableStream({
        start(c){
          c.enqueue(Buffer.from('a'));
          const timer=setTimeout(()=>{
            c.enqueue(Buffer.from('b'));c.enqueue(Buffer.from('c'));c.close();
          },2100);
          signal.addEventListener('abort',()=>{clearTimeout(timer);c.error(signal.reason)},{once:true});
        }
      });
    };
    const stream=adaptive.pull({origin,cert,bytes:3,rate:10,signal:AbortSignal.timeout(6000),fetchPart});
    assert.equal(await collect(stream),'abc');
    assert.deepEqual(calls,transport==='ws'?[['tcp',0]]:[['tcp',0],['quic',1]]);
  }));
});
const partial=()=>new Response(new ReadableStream({
  start(c){c.enqueue(Buffer.from('abc'));c.close()}
}),{headers:{'content-length':'6'}});
test('loss selects QUIC; on interruption only missing bytes go over TCP',async()=>{
  const calls=[];
  const p=receiver(async(url,init,remote)=>{
    calls.push([remote,init.headers.range]);
    return remote?partial():new Response('def',{status:206,headers:{'content-range':'bytes 3-5/6','content-length':'3'}});
  },policy('2.0%'));
  assert.equal(await collect(await p.openOffer(origin,key,6,AbortSignal.timeout(3000),cert,4)),'abcdef');
  assert.deepEqual(calls,[[cert,undefined],[undefined,'bytes=3-']]);
  const [r]=p.config.adaptive.snapshot();
  assert.equal(r.mode,'tcp');
  assert.equal(r.resumed,3);
  assert.equal(r.tcpBytes,3);
  assert.equal(r.quicBytes,3);
  assert.equal((await p.config.adaptive.choose(origin,cert)).mode,'tcp');
});
test('reject mismatched Content-Range; never try a third time',async()=>{
  let calls=0;
  const p=receiver(async()=>++calls===1?partial():new Response('xyz',{status:206,
    headers:{'content-range':'bytes 2-4/6','content-length':'3'}}));
  await assert.rejects(collect(await p.openOffer(origin,key,6,AbortSignal.timeout(3000),cert,4)),/incomplete/);
  assert.equal(calls,2);
});
test('no transport retry on authorization failure or user cancellation',async()=>{
  for (const cancel of [false,true]) {
    const ctrl=new AbortController();
    let count=0;
    const p=receiver(async()=>{
      count++;
      if(cancel){ctrl.abort();throw ctrl.signal.reason}
      return new Response(null,{status:401});
    });
    await assert.rejects(collect(await p.openOffer(origin,key,6,ctrl.signal,cert,4)));
    assert.equal(count,1);
    assert.equal(p.config.adaptive.snapshot()[0].switches,0);
  }
});
test('offer enforces authentication, valid offsets, one resume and expiry', async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'ictp-offer-'));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const rt=await startRuntime({dataDir,port:0,pullTransfers:true});
  t.after(()=>rt.close());
  let url;
  const get=(range)=>fetch(url,{headers:{authorization:'Bearer '+rt.config.token,...(range?{range}:{})}});
  await rt.peer.withOffer(async function*(start){yield Buffer.from('abcdef').subarray(start)},6,AbortSignal.timeout(5000),async key=>{
    url=rt.url+'/peer/offers/'+key;
    assert.equal((await fetch(url)).status,401);
    assert.equal((await get('bytes=6-')).status,416);
    assert.equal(await (await get()).text(),'abcdef');
    assert.equal((await get()).status,409);
    const tail=await get('bytes=3-');
    assert.equal(tail.status,206);
    assert.equal(tail.headers.get('content-range'),'bytes 3-5/6');
    assert.equal(await tail.text(),'def');
    assert.equal((await get('bytes=4-')).status,409);
  });
  assert.equal((await get()).status,404);
});
