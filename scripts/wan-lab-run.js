import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const composeFile = 'compose.wan-lab.yaml';
const home = 'http://127.0.0.1:18887';
const origin = 'http://127.0.0.1:18890';
const sourceUrl = 'http://198.18.0.20:8790/sample.bin';
const token = 'ictp2p-wan-lab-token';
const docker = (...args) => execFileSync('docker', args, {encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const service = (name, ...args) => docker('compose','-f',composeFile,'exec','-T',name,...args);

function up() {
  console.log('Starting two port-preserving NATs without inbound UDP mappings');
  execFileSync('docker', ['compose','-f',composeFile,'up','-d','--no-build','--force-recreate',
    'gateway-home','gateway-peer','home','peer-a','control','origin'], {
    env:{...process.env,ICTP_NAT_FORWARD:'0'},stdio:'pipe',
  });
}

async function until(check, timeout = 90000, ignoreErrors = false) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { const result = await check(); if (result) return result; }
    catch (error) { if (!ignoreErrors) throw error; }
    await delay(500);
  }
  throw new Error('WAN lab timed out waiting for a condition');
}

async function api(path, body) {
  const response = await fetch(home + path, {
    headers:{authorization:`Bearer ${token}`,...(body ? {'content-type':'application/json'} : {})},
    ...(body ? {method:'POST',body:JSON.stringify(body)} : {}),
    signal:AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

function handshake(name, peerKey) {
  const line = service(name,'wg','show','wg0','latest-handshakes').split('\n')
    .find(row => row.startsWith(peerKey+'\t'));
  return Number(line?.split('\t')[1] || 0);
}

function transfers(name) {
  return new Map(service(name,'wg','show','wg0','transfer').split('\n').map(row => {
    const [key,rx,tx] = row.split('\t');
    return [key,{rx:Number(rx),tx:Number(tx)}];
  }));
}

up();
const homeKey = await until(() => service('home','wg','show','wg0','public-key'),90000,true);
const peerKey = await until(() => service('peer-a','wg','show','wg0','public-key'),90000,true);
const controlKey = await until(() => service('control','wg','show','wg0','public-key'),90000,true);
await until(() => handshake('home',controlKey) > 0 && handshake('peer-a',controlKey) > 0,90000,true);
console.log('Both nodes authenticated and opened outbound NAT mappings to control');
await until(() => handshake('home',peerKey) > 0 && handshake('peer-a',homeKey) > 0,90000,true);
for (const name of ['gateway-home','gateway-peer']) {
  const rules = service(name,'nft','list','table','ip','wan_nat');
  assert.doesNotMatch(rules,/dnat to/,`${name} has an inbound UDP mapping`);
  assert.match(rules,/udp sport 51820 counter packets [1-9]/,`${name} has no outbound WireGuard NAT traffic`);
}
const observed = service('control','wg','show','wg0','endpoints');
assert.match(observed,/198\.18\.0\.101:51820/);
assert.match(observed,/198\.18\.0\.102:51820/);
const health = service('peer-a','node','-e',
  "fetch('http://10.203.0.1:8787/health',{signal:AbortSignal.timeout(5000)}).then(r=>{if(!r.ok)process.exit(1);console.log(r.status)})");
assert.equal(health,'200');
let privateReachable = false;
try { service('peer-a','ping','-c','1','-W','1','172.28.1.10'); privateReachable = true; }
catch { /* Gateway firewall blocks the other private subnet. */ }
assert.equal(privateReachable,false,'peer bypassed the NAT gateway to reach home private IP');
console.log('No inbound mapping: direct WireGuard handshake and business HTTP work; private IPs remain isolated');

const manifestResponse = await fetch(origin+'/manifest');
assert.ok(manifestResponse.ok);
const manifest = await manifestResponse.json();
await until(async () => (await api('/api/state')).nodes.filter(node => node.online).length === 2,90000,true);
await until(async () => !(await api('/api/state')).measurement.running);
await api('/api/measure',{sourceUrl,bytes:256*1024});
const measured = await until(async () => {
  const state = await api(`/api/state?source=${encodeURIComponent(sourceUrl)}&sink=home`);
  return !state.measurement.running && state.measurement.pairCount === 2 && state;
});
assert.equal(measured.measurement.errors.length,0,JSON.stringify(measured.measurement.errors));

const before = transfers('home');
const controlBefore = transfers('control');
const created = await api('/api/jobs',{url:sourceUrl,sinkId:'home',chunkSize:512*1024,expectedSha256:manifest.sha256});
const completed = await until(async () => {
  const state = await api('/api/state');
  const job = state.jobs.find(item => item.id === created.id);
  if (job?.status === 'failed') throw new Error(job.error);
  return job?.status === 'complete' && job;
},180000);
assert.equal(completed.sha256,manifest.sha256);
const diskHash = service('home','node','-e',
  "const fs=require('node:fs'),crypto=require('node:crypto');const h=crypto.createHash('sha256');fs.createReadStream(process.argv[1]).on('data',c=>h.update(c)).on('end',()=>console.log(h.digest('hex')))",
  completed.outputPath);
assert.equal(diskHash,manifest.sha256);
const after = transfers('home');
const controlAfter = transfers('control');
const directBytes = after.get(peerKey).rx - before.get(peerKey).rx;
let controlBytes = 0;
for (const key of [peerKey,homeKey]) {
  for (const direction of ['rx','tx']) {
    const delta = controlAfter.get(key)[direction] - controlBefore.get(key)[direction];
    assert.ok(delta >= 0, 'control WireGuard counters reset during transfer');
    controlBytes += delta;
  }
}
assert.ok(directBytes >= manifest.size,'direct peer link did not carry the full payload');
// The discovery tunnel also carries handshake and keepalive packets.
assert.ok(controlBytes < 64*1024, 'unexpected traffic on the discovery tunnel');
console.log(`WireGuard bytes during job: direct RX ${directBytes}, control RX + TX ${controlBytes}`);
console.log(`Measured 2 directed links; downloaded ${manifest.size} bytes through both NATs`);
console.log(`Verified SHA-256: ${diskHash}`);
console.log('Automatic WireGuard UDP hole punching passed on port-preserving NATs');
