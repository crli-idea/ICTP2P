#!/usr/bin/env node
import { startRuntime } from './runtime.js';
import { publicKey, startTunnel } from './tunnel.js';
import { startEasyTier } from './easytier.js';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';

const [role='coordinator',...args]=process.argv.slice(2);
const options={role};
const binary=process.env.ICTP_TUNNEL_BIN || resolve('bin',process.platform==='win32'?'ictp-tunnel.exe':'ictp-tunnel');
const names={'--port':'port','--host':'host','--advertise':'advertise','--data':'dataDir','--name':'name','--id':'id','--token':'token','--coordinator':'coordinator','--up-mbps':'upMbps','--down-mbps':'downMbps'};
try {
  if (role === '--help' || args.includes('--help')) {
    console.log(`ICTP2P — Node.js 22+
node src/cli.js coordinator [options]
node src/cli.js agent --coordinator http://HOST:8787 [options]
node src/cli.js public --data DIRECTORY

--mode direct          Existing network (default), static, managed or easytier
--mesh-ip IP           EasyTier virtual IP (10.203.0.1 through 10.203.0.253)
--seed URL             EasyTier endpoint, e.g. wss://all.1663543.xyz/ictp/seed or ssh://aliyun
--no-quic              Disable EasyTier QUIC Proxy in both directions
--host 127.0.0.1       Direct mode bind interface
--advertise URL        Direct mode reachable HTTP(S) origin
--port PORT            Coordinator: 8787, agent: 8788
--data DIRECTORY       Persistent identity, jobs, cache and downloads
--id ID                Download peer ID
--name NAME            Display name
--token SECRET         Shared token (or set ICTP_TOKEN)
--up-mbps NUMBER       Shared upload budget, default 100
--down-mbps NUMBER     Shared download budget, default 300
--no-download          Relay/aggregation only
--peers FILE           Required for static mode
--udp-port PORT        WireGuard default 51820, EasyTier default 11010

EasyTier: set ICTP_ET_SECRET (shared random network secret, at least 24 characters)
and ICTP_ET_BIN (directory with easytier-core and easytier-cli, default bin).

Use direct HTTP only on a trusted network. Tunnel modes use bin/ictp-tunnel
or ICTP_TUNNEL_BIN. Managed mode requires ICTP_CONTROL_URL (HTTPS),
ICTP_DEVICE_ID and ICTP_DEVICE_TOKEN. Use separate data directories per mode.`);
    process.exit(0);
  }
  for (let i=0;i<args.length;i++) {
    if (args[i] === '--no-download') {options.allowDownload=false;continue;}
    if (args[i] === '--no-quic') {options.noQuic=true;continue;}
    const key=names[args[i]]||({'--mode':'mode','--peers':'peers','--udp-port':'udp','--mesh-ip':'ip','--seed':'seed'})[args[i]];if (!key || args[i+1] === undefined) throw new Error(`Unknown or incomplete option: ${args[i]}`);
    const value=args[++i];options[key]=['port','upMbps','downMbps'].includes(key) ? Number(value):value;
  }
  if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)) throw new Error('Invalid port');
  const {mode='direct',peers,udp,ip,seed,noQuic,...settings}=options;
  if(role==='public'){
    if(!settings.dataDir)throw Error('Specify the same --data directory as the static node');
    console.log(await publicKey(binary,settings.dataDir));
    process.exit(0);
  }
  if(!['direct','static','managed','easytier'].includes(mode)||!!peers!==(mode==='static'))throw Error('Use --mode direct, --mode static --peers FILE, --mode managed or --mode easytier');
  if(mode!=='easytier'&&(ip||seed||noQuic))throw Error('EasyTier flags require --mode easytier');
  if(mode==='direct'&&udp!==undefined)throw Error('--udp-port requires a tunnel mode');
  if(mode!=='direct'&&(options.host||options.advertise))throw Error('Tunnel addresses are configured automatically');
  settings.dataDir??=mode==='direct'?'data':resolve('data',mode,role);
  const snapshot=peers?JSON.parse(await readFile(peers,'utf8')):undefined;
  const onExit=(_,message)=>{console.error(message);process.exitCode=1};
  const runtime=mode==='direct'?await startRuntime(settings):mode==='easytier'?await startEasyTier(settings,{
    ip,seed,udp:Number(udp??11010),secret:process.env.ICTP_ET_SECRET,quic:!noQuic,onExit,
  }):await startTunnel(settings,{
    binary,dir:settings.dataDir,mode,udp:Number(udp??51820),peers:snapshot,
    id:snapshot?.id??process.env.ICTP_DEVICE_ID,origin:process.env.ICTP_CONTROL_URL,token:process.env.ICTP_DEVICE_TOKEN,
    onExit,
  });
  console.log(`\nICTP2P ${role} ready\nPeer: ${runtime.config.name} (${runtime.config.id})\nURL: ${runtime.url}\nData: ${runtime.config.dataDir}`);
  if (role === 'coordinator') console.log(`\nOpen ${runtime.localURL||runtime.url}\nAccess token: ${runtime.config.token}\n\nGive agents the peer URL and download token.\n`);
  let exiting=false;
  for (const signal of ['SIGINT','SIGTERM']) process.on(signal,async() => {if (exiting) return;exiting=true;await runtime.close();process.exit(0);});
} catch(e) {console.error(e.message);process.exitCode=1;}
