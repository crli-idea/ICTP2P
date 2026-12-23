// Run inside home. The controller (if any) must already be stopped.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';

const mode = process.env.ICTP_MODE;
const base = mode==='app' ? readFileSync('/data/local-url','utf8') : `http://${mode === 'direct' ? 'home' : '10.203.0.1'}:8787`;
const source = {direct:'peer-a', static:'10.203.0.2', managed:'198.18.1.20',app:'198.18.1.20'}[mode];
const sourceUrl = `http://${source}:8790/sample.bin`;
const peerKey = process.argv[2];

async function api(path, body) {
  const response = await fetch(`${base}/api/${path}`, {
    headers:{authorization:`Bearer ${process.env.ICTP_TOKEN}`, 'content-type':'application/json'},
    method:body ? 'POST' : 'GET', body:JSON.stringify(body), signal:AbortSignal.timeout(15000),
  });
  if (!response.ok) throw Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

async function waitFor(description, check, timeout = 45000) {
  const end = Date.now() + timeout;
  do {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      if (error.cause?.code !== 'ECONNREFUSED') throw error;
    }
    await delay(400);
  } while (Date.now() < end);
  throw Error(`Timed out waiting for ${description}`);
}

function received() {
  if (mode === 'direct'||mode==='app') return 0;
  const rows = execFileSync('wg',['show','wg0','transfer'],{encoding:'utf8'}).split('\n');
  const row = rows.find(line => line.startsWith(peerKey+'\t'));
  assert.ok(row, 'missing direct peer');
  return Number(row.split('\t')[1]);
}

await waitFor('both participants',async () => {
  const state = await api('state');
  return !state.measurement.running && state.nodes.filter(n => n.online).length === 2;
});
const response = await fetch(`http://${source}:8790/manifest`,{signal:AbortSignal.timeout(10000)});
assert.ok(response.ok);
const manifest = await response.json();
assert.equal(manifest.size,32*1024**2);
await api('measure',{sourceUrl,bytes:256*1024});
const state = await waitFor('measurements',async () => {
  const current = await api('state');
  return !current.measurement.running && current;
});
assert.deepEqual(state.measurement.errors,[]);
assert.deepEqual(state.links.filter(l => l.mbps > 0).map(l => `${l.from}>${l.to}`).sort(),
  ['home>peer-a','peer-a>home']);
const before = received();
const {id} = await api('jobs',{url:sourceUrl,sinkId:'home',chunkSize:512*1024,expectedSha256:manifest.sha256});
const job = await waitFor('file',async () => {
  const current = (await api('state')).jobs.find(item => item.id === id);
  if (current?.status === 'failed') throw Error(current.error);
  return current?.status === 'complete' && current;
},180000);
assert.deepEqual(job.plan.routes.map(route => route.path),[['peer-a','home']]);
assert.equal(job.receivedBytes,manifest.size);
const hash = createHash('sha256').update(readFileSync(job.outputPath)).digest('hex');
assert.equal(hash,manifest.sha256);
assert.equal(hash,job.sha256);
const rx = received() - before;
if (mode === 'static'||mode==='managed') assert.ok(rx >= manifest.size,`only ${rx} direct RX bytes`);
console.log(`${mode}: 2 directed links, peer-a -> home, ${job.completedChunks} chunks, ${job.receivedBytes} bytes`);
console.log(`SHA-256 ${hash}` + (rx ? `, WireGuard direct RX ${rx}` : ''));
