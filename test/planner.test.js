import test from 'node:test';
import assert from 'node:assert/strict';
import { planNetwork } from '../src/planner.js';

const n=(id,upMbps=100,downMbps=100,rest={}) => ({id,upMbps,downMbps,...rest});
const l=(from,to,mbps) => ({from,to,mbps});
const almost=(a,b) => assert.ok(Math.abs(a-b)<1e-5,`${a} != ${b}`);
function valid(input,result) {
  const up={},down={},origins={},edges={};let total=0;
  for (const r of result.routes) {
    assert.equal(r.path.at(-1),input.sinkId);assert.equal(new Set(r.path).size,r.path.length);assert.ok(r.mbps>0);total+=r.mbps;
    origins[r.path[0]]=(origins[r.path[0]] || 0)+r.mbps;
    for (const id of r.path) down[id]=(down[id] || 0)+r.mbps;
    for (let i=0;i<r.path.length-1;i++) {const a=r.path[i],b=r.path[i+1];up[a]=(up[a] || 0)+r.mbps;edges[a+'>'+b]=(edges[a+'>'+b] || 0)+r.mbps;}
  }
  almost(total,result.rateMbps);
  for (const node of input.nodes) {assert.ok((up[node.id] || 0)<=node.upMbps+1e-5);assert.ok((down[node.id] || 0)<=node.downMbps+1e-5);assert.ok((origins[node.id] || 0)<=(input.sourceRates[node.id] || 0)+1e-5);}
  for (const [key,value] of Object.entries(edges)) assert.ok(value<=input.links.find(l => l.from+'>'+l.to === key).mbps+1e-5);
}
test('asymmetric links can make a relay faster than direct delivery',() => {
  const input={nodes:[n('a'),n('b'),n('home')],links:[l('a','home',2),l('a','b',30),l('b','a',1),l('b','home',40)],sourceRates:{a:50},sinkId:'home'};
  const result=planNetwork(input);almost(result.rateMbps,32);assert.ok(result.routes.some(r => r.path.join('>') === 'a>b>home'));valid(input,result);
});
test('outgoing links share one node upload budget',() => {
  const input={nodes:[n('a',50),n('b'),n('home')],links:[l('a','home',40),l('a','b',50),l('b','home',100)],sourceRates:{a:100},sinkId:'home'};
  const result=planNetwork(input);almost(result.rateMbps,50);valid(input,result);
});
test('origin downloads and received relay traffic share downlink capacity',() => {
  const input={nodes:[n('a'),n('b',100,50),n('home')],links:[l('a','b',100),l('b','home',100)],sourceRates:{a:100,b:30},sinkId:'home'};
  const result=planNetwork(input);almost(result.rateMbps,50);valid(input,result);
});
test('final receiver cannot exceed its own downlink',() => {
  const input={nodes:[n('a'),n('b'),n('home',100,25)],links:[l('a','home',100),l('b','home',100)],sourceRates:{a:100,b:100,home:10},sinkId:'home'};
  const result=planNetwork(input);almost(result.rateMbps,25);valid(input,result);
});
test('minimum cost favors direct routes at equal useful throughput',() => {
  const input={nodes:[n('a'),n('b'),n('home')],links:[l('a','home',50),l('a','b',100),l('b','home',100)],sourceRates:{a:80},sinkId:'home'};
  const result=planNetwork(input);almost(result.routes.find(r => r.path.length===2).mbps,50);almost(result.rateMbps,80);valid(input,result);
});
test('residual routing can undo an early path to reach the maximum flow',() => {
  const input={nodes:['a','b','x','y','home'].map(id => n(id)),links:[l('a','x',10),l('a','y',10),l('b','x',10),l('x','home',10),l('y','home',10)],sourceRates:{a:10,b:10},sinkId:'home'};
  const result=planNetwork(input);almost(result.rateMbps,20);valid(input,result);
});
test('relay-only and offline nodes are respected',() => {
  const input={nodes:[n('a'),n('b',100,100,{allowDownload:false}),n('offline',100,100,{online:false}),n('home')],links:[l('a','b',20),l('b','home',20),l('offline','home',100)],sourceRates:{a:20,b:100,offline:100},sinkId:'home'};
  const result=planNetwork(input);almost(result.rateMbps,20);assert.deepEqual(result.routes[0].path,['a','b','home']);
});
test('random directed graphs never violate budgets or invent routes',() => {
  let seed=42;const random=() => {seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/2**32;};
  for (let run=0;run<100;run++) {
    const nodes=Array.from({length:5},(_,i) => n('n'+i,1+random()*100,1+random()*100)),links=[];
    for (const a of nodes) for (const b of nodes) if (a!==b && random()>.25) links.push(l(a.id,b.id,random()*100));
    const input={nodes,links,sourceRates:Object.fromEntries(nodes.map(n => [n.id,random()*80])),sinkId:'n4'};valid(input,planNetwork(input));
  }
});
