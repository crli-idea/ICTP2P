import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { request } from '../src/common.js';
import { startRuntime } from '../src/runtime.js';

const id = process.env.ICTP_DEVICE_ID;
const credential = process.env.ICTP_DEVICE_TOKEN;
const control = process.env.ICTP_CONTROL_URL || 'http://control:8791';
const endpoint = process.env.ICTP_WG_ENDPOINT || (process.env.ICTP_AUTO_PUNCH === '1' ? undefined : `${id}:51820`);
if (!id || !credential) throw new Error('ICTP_DEVICE_ID and ICTP_DEVICE_TOKEN are required');

const run = (command, ...args) => execFileSync(command, args, {encoding:'utf8'}).trim();
if (process.env.ICTP_GATEWAY) run('ip', 'route', 'replace', 'default', 'via', process.env.ICTP_GATEWAY);
const dataDir = '/data';
await mkdir(dataDir, {recursive:true});
const keyFile = join(dataDir, 'wg-private.key');
let privateKey;
try { privateKey = (await readFile(keyFile, 'utf8')).trim(); }
catch (error) {
  if (error.code !== 'ENOENT') throw error;
  privateKey = run('wg', 'genkey');
  await writeFile(keyFile, `${privateKey}\n`, {mode:0o600, flag:'wx'});
}
const publicKey = execFileSync('wg', ['pubkey'], {input:`${privateKey}\n`, encoding:'utf8'}).trim();
const joinNetwork = () => request(`${control}/api/join`, credential, {body:{id, publicKey, endpoint}, timeout:4000});
let joined;
for (let attempt = 0; attempt < 30; attempt++) {
  try { joined = await joinNetwork(); break; }
  catch (error) {
    if (error.httpStatus) throw error;
    await delay(1000);
  }
}
if (!joined) throw new Error('Control server did not become reachable');

run('ip', 'link', 'add', 'dev', 'wg0', 'type', 'wireguard');
run('ip', 'address', 'add', `${joined.ip}/32`, 'dev', 'wg0');
run('wg', 'set', 'wg0', 'private-key', keyFile, 'listen-port', '51820');
run('ip', 'link', 'set', 'wg0', 'up');
if (joined.tunnel) {
  run('wg','set','wg0','peer',joined.tunnel.publicKey,'allowed-ips',`${joined.tunnel.ip}/32`,
    'endpoint',joined.tunnel.endpoint,'persistent-keepalive','10');
  run('ip','route','replace',`${joined.tunnel.ip}/32`,'dev','wg0');
  // A packet to the control tunnel creates the NAT mapping on the actual WireGuard UDP socket.
  try { run('ping','-c','1','-W','2',joined.tunnel.ip); } catch { /* The handshake can complete after the first probe. */ }
}
const configured = new Map();
function configure(peers) {
  const next = new Map(peers.map(peer => [peer.id, peer]));
  for (const [peerId, old] of configured) {
    if (next.has(peerId) && next.get(peerId).publicKey === old.publicKey && next.get(peerId).ip === old.ip) continue;
    run('wg', 'set', 'wg0', 'peer', old.publicKey, 'remove');
    run('ip', 'route', 'del', `${old.ip}/32`, 'dev', 'wg0');
    configured.delete(peerId);
  }
  for (const [peerId, peer] of next) {
    run('wg', 'set', 'wg0', 'peer', peer.publicKey, 'allowed-ips', `${peer.ip}/32`, 'endpoint', peer.endpoint, 'persistent-keepalive', '25');
    run('ip', 'route', 'replace', `${peer.ip}/32`, 'dev', 'wg0');
    configured.set(peerId, peer);
  }
}
configure(joined.peers);
const sync = setInterval(async () => {
  try { configure((await joinNetwork()).peers); }
  catch (error) { console.error(`Control sync: ${error.message}`); }
}, 5000);

const home = process.env.ICTP_HOME_IP || '10.203.0.1';
const role = id === 'home' ? 'coordinator' : 'agent';
const port = role === 'coordinator' ? 8787 : 8788;
const runtime = await startRuntime({role, id, host:'0.0.0.0', port, advertise:`http://${joined.ip}:${port}`,
  coordinator:role === 'agent' ? `http://${home}:8787` : undefined,
  dataDir, allowDownload:role !== 'coordinator'});
console.log(`${id} ready at ${runtime.url}; WireGuard public key ${publicKey}`);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
  clearInterval(sync); await runtime.close(); process.exit(0);
});
