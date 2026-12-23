import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { startControl } from '../src/control.js';

const members = JSON.parse(process.env.ICTP_CONTROL_MEMBERS || '{}');
const tunnelEndpoint = process.env.ICTP_CONTROL_WG_ENDPOINT;
const run = (command, ...args) => execFileSync(command,args,{encoding:'utf8'}).trim();
let tunnel;
let onJoin;
let resolveEndpoint;
if (tunnelEndpoint) {
  await mkdir('/data',{recursive:true});
  let privateKey;
  try { privateKey = (await readFile('/data/control-wg-private.key','utf8')).trim(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    privateKey = run('wg','genkey');
    await writeFile('/data/control-wg-private.key',privateKey+'\n',{mode:0o600,flag:'wx'});
  }
  const publicKey = execFileSync('wg',['pubkey'],{input:privateKey+'\n',encoding:'utf8'}).trim();
  run('ip','link','add','dev','wg0','type','wireguard');
  run('ip','address','add','10.203.0.254/32','dev','wg0');
  run('wg','set','wg0','private-key','/data/control-wg-private.key','listen-port','51820');
  run('ip','link','set','wg0','up');
  tunnel = {publicKey,endpoint:tunnelEndpoint,ip:'10.203.0.254'};
  onJoin = ({ip,publicKey:peerKey}) => run('wg','set','wg0','peer',peerKey,'allowed-ips',`${ip}/32`);
  resolveEndpoint = ({publicKey:peerKey}) => {
    const line = run('wg','show','wg0','endpoints').split('\n').find(row => row.startsWith(peerKey+'\t'));
    const observed = line?.split('\t')[1];
    return observed && observed !== '(none)' ? observed : undefined;
  };
}
const control = await startControl({members, host:'0.0.0.0', port:8791, dataDir:'/data', tunnel, onJoin, resolveEndpoint});
console.log(`Control ready on port ${control.port}`);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { await control.close(); process.exit(0); });
