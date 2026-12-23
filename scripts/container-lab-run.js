import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const token = 'ictp2p-local-lab-token';
const home = 'http://127.0.0.1:18787';
const origin = 'http://127.0.0.1:18790';
const sourceUrl = 'http://origin:8790/sample.bin';
const control = 'http://127.0.0.1:18791';
const services = ['home', 'peer-a', 'peer-b', 'peer-c', 'peer-d', 'origin'];

function docker(...args) {
  return execFileSync('docker', args, {encoding:'utf8'}).trim();
}

function container(service) {
  return docker('compose', '-f', 'compose.lab.yaml', 'ps', '-q', service);
}

const containers = Object.fromEntries(services.map(service => [service, container(service)]));
for (const [service, id] of Object.entries(containers)) {
  assert.ok(id, `${service} is not running`);
}

const ips = Object.fromEntries(services.map(service => [
  service,
  docker('inspect', '-f', '{{range.NetworkSettings.Networks}}{{.IPAddress}}{{end}}', containers[service]),
]));

function shape(source, limits) {
  const id = containers[source];
  const current = docker('exec', id, 'tc', 'qdisc', 'show', 'dev', 'eth0');
  if (current.includes('qdisc htb 1:')) docker('exec', id, 'tc', 'qdisc', 'del', 'dev', 'eth0', 'root');
  docker('exec', id, 'tc', 'qdisc', 'add', 'dev', 'eth0', 'root', 'handle', '1:', 'htb', 'default', '99');
  docker('exec', id, 'tc', 'class', 'add', 'dev', 'eth0', 'parent', '1:', 'classid', '1:1', 'htb', 'rate', '1000mbit');
  docker('exec', id, 'tc', 'class', 'add', 'dev', 'eth0', 'parent', '1:1', 'classid', '1:99', 'htb', 'rate', '200mbit');
  for (const [index, [target, rate]] of limits.entries()) {
    const classId = `1:${index+10}`;
    docker('exec', id, 'tc', 'class', 'add', 'dev', 'eth0', 'parent', '1:1', 'classid', classId, 'htb', 'rate', `${rate}mbit`);
    docker('exec', id, 'tc', 'filter', 'add', 'dev', 'eth0', 'protocol', 'ip', 'parent', '1:', 'prio', '1',
      'u32', 'match', 'ip', 'dst', `${ips[target]}/32`, 'flowid', classId);
    console.log(`${source} -> ${target}: ${rate} Mbps`);
  }
}

async function api(path, body) {
  const response = await fetch(home+path, {
    headers:{authorization:`Bearer ${token}`,...(body ? {'content-type':'application/json'} : {})},
    ...(body ? {method:'POST',body:JSON.stringify(body)} : {}),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

async function until(check, timeout = 120000) {
  const deadline = Date.now()+timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(500);
  }
  throw new Error('Timed out waiting for the download');
}

shape('peer-a', [['home',8],['peer-b',32]]);
shape('peer-b', [['home',30]]);
shape('peer-c', [['home',20]]);
shape('peer-d', [['home',12]]);
shape('origin', [['peer-b',2],['peer-c',20],['peer-d',12]]);

const manifestResponse = await fetch(origin+'/manifest');
assert.ok(manifestResponse.ok);
const manifest = await manifestResponse.json();
const homeKey = docker('exec', containers.home, 'wg', 'show', 'wg0', 'public-key');
const wrongCredential = await fetch(control+'/api/join', {
  method:'POST',headers:{authorization:'Bearer wrong-device-credential','content-type':'application/json'},
  body:JSON.stringify({id:'home',publicKey:homeKey,endpoint:'home:51820'}),
});
assert.equal(wrongCredential.status,401,'control accepted an invalid device credential');
const changedKey = await fetch(control+'/api/join', {
  method:'POST',headers:{authorization:'Bearer lab-home-enrollment-001','content-type':'application/json'},
  body:JSON.stringify({id:'home',publicKey:Buffer.alloc(32,7).toString('base64'),endpoint:'home:51820'}),
});
assert.equal(changedKey.status,409,'control accepted a replacement key without rotation');
await until(async () => (await api('/api/state')).nodes.filter(node => node.online).length === 5);
for (const service of services.filter(name => name !== 'origin')) {
  const address = docker('exec', containers[service], 'ip', '-4', 'address', 'show', 'dev', 'wg0');
  assert.match(address,/10\.203\.0\.[1-5]\/32/,`${service} lacks a WireGuard virtual IP`);
}

async function measure() {
  await until(async () => !(await api('/api/state')).measurement.running);
  for (;;) {
    try {
      await api('/api/measure', {sourceUrl,bytes:256*1024});
      break;
    } catch (error) {
      if (!error.message.includes('/api/measure: 409')) throw error;
      await until(async () => !(await api('/api/state')).measurement.running);
    }
  }
  const startedAt = Date.now();
  const measured = await until(async () => {
    const state = await api(`/api/state?source=${encodeURIComponent(sourceUrl)}&sink=home`);
    return !state.measurement.running && state.measurement.pairCount === 20
      && state.measurement.finishedAt >= startedAt && state;
  });
  assert.equal(measured.measurement.errors.length,0,JSON.stringify(measured.measurement.errors));
  console.log('Measured 20 directed peer links and 4 source links');
  console.log('Planned routes:', measured.preview.routes.map(route => route.path.join(' -> ')).join(' | '));
  return measured;
}

async function download() {
  const created = await api('/api/jobs', {
    url:sourceUrl,
    sinkId:'home',
    chunkSize:512*1024,
    expectedSha256:manifest.sha256,
  });
  const startedAt = Date.now();
  const completed = await until(async () => {
    const state = await api('/api/state');
    const job = state.jobs.find(job => job.id === created.id);
    if (job?.status === 'failed') throw new Error(job.error);
    return job?.status === 'complete' && job;
  }, 180000);
  assert.equal(completed.sha256,manifest.sha256);
  const summary = docker('exec', containers.home, 'node', '-e',
    `const fs=require('node:fs'); const s=JSON.parse(fs.readFileSync('/data/coordinator.json')); const j=s.jobs.find(j=>j.id==='${created.id}'); console.log(JSON.stringify(j.chunks.map(c=>c.route?.join('>'))))`);
  const routesUsed = JSON.parse(summary);
  console.log(`Downloaded ${manifest.size} bytes in ${((Date.now()-startedAt)/1000).toFixed(1)} s`);
  console.log('Actual routes:', [...new Set(routesUsed)].join(' | '));
  console.log(`Final SHA-256: ${completed.sha256}`);
  console.log(`Final file: ${completed.outputPath}`);
  return routesUsed;
}

const firstPlan = await measure();
assert.ok(firstPlan.preview.routes.some(route => route.path.join('>') === 'peer-a>peer-b>home'),
  'expected a relay route from peer-a through peer-b');
const firstRoutes = await download();
assert.ok(firstRoutes.includes('peer-a>peer-b>home'),'expected actual chunks to use the relay');
assert.deepEqual(new Set(firstRoutes.map(route => route.split('>')[0])),
  new Set(['peer-a','peer-b','peer-c','peer-d']));

docker('exec', containers['peer-a'], 'tc', 'class', 'change', 'dev', 'eth0', 'parent', '1:1',
  'classid', '1:10', 'htb', 'rate', '40mbit');
docker('exec', containers['peer-b'], 'tc', 'class', 'change', 'dev', 'eth0', 'parent', '1:1',
  'classid', '1:10', 'htb', 'rate', '2mbit');
console.log('Changed peer-a -> home to 40 Mbps and peer-b -> home to 2 Mbps');
const secondPlan = await measure();
assert.ok(secondPlan.preview.routes.some(route => route.path.join('>') === 'peer-a>home'));
assert.ok(!secondPlan.preview.routes.some(route => route.path.join('>') === 'peer-a>peer-b>home'));
const secondRoutes = await download();
assert.ok(secondRoutes.includes('peer-a>home'),'expected peer-a to send directly after the speed change');
assert.ok(!secondRoutes.includes('peer-a>peer-b>home'),'old relay route remained after the speed change');
for (const service of services.filter(name => name !== 'origin')) {
  const handshakes = docker('exec', containers[service], 'wg', 'show', 'wg0', 'latest-handshakes');
  assert.ok(handshakes.split('\n').some(line => Number(line.trim().split(/\s+/)[1]) > 0),
    `${service} has no WireGuard handshake`);
  const transfers = docker('exec', containers[service], 'wg', 'show', 'wg0', 'transfer');
  assert.ok(transfers.split('\n').some(line => {
    const [,received,sent] = line.trim().split(/\s+/);
    return Number(received) > 0 && Number(sent) > 0;
  }),`${service} has no bidirectional WireGuard traffic`);
}
console.log('Device credentials, pinned keys, WireGuard handshakes and transfer counters verified');
