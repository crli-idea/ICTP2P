#!/usr/bin/env node
import { startRuntime } from './runtime.js';

const [role='coordinator',...args]=process.argv.slice(2);
const options={role};
const names={'--port':'port','--host':'host','--advertise':'advertise','--data':'dataDir','--name':'name','--id':'id','--token':'token','--coordinator':'coordinator','--up-mbps':'upMbps','--down-mbps':'downMbps'};
try {
  if (role === '--help' || args.includes('--help')) {
    console.log(`ICTP2P — Node.js 22+\n\nnode src/cli.js coordinator [options]\nnode src/cli.js agent --coordinator http://HOST:8787 [options]\n\n--host 127.0.0.1       Bind interface; use 0.0.0.0 for remote peers\n--advertise URL        This peer's reachable HTTP(S) origin\n--port PORT            Coordinator: 8787, agent: 8788\n--data DIRECTORY       Persistent identity, jobs, cache and downloads\n--name NAME            Display name\n--token SECRET         Shared token (or set ICTP_TOKEN)\n--up-mbps NUMBER       Shared upload budget, default 100\n--down-mbps NUMBER     Shared download budget, default 300\n--no-download          Relay/aggregation only; do not fetch from origin\n\nUse a trusted VPN or TLS reverse proxy between remote devices.\nThis version does not implement automatic NAT hole punching.`);
    process.exit(0);
  }
  for (let i=0;i<args.length;i++) {
    if (args[i] === '--no-download') {options.allowDownload=false;continue;}
    const key=names[args[i]];if (!key || args[i+1] === undefined) throw new Error(`Unknown or incomplete option: ${args[i]}`);
    const value=args[++i];options[key]=['port','upMbps','downMbps'].includes(key) ? Number(value):value;
  }
  if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)) throw new Error('Invalid port');
  const runtime=await startRuntime(options);
  console.log(`\nICTP2P ${role} ready\nPeer: ${runtime.config.name} (${runtime.config.id})\nURL: ${runtime.url}\nData: ${runtime.config.dataDir}`);
  if (role === 'coordinator') console.log(`\nOpen http://127.0.0.1:${runtime.port}\nAccess token: ${runtime.config.token}\n\nAgents must use the same token and a reachable --advertise URL.\n`);
  let exiting=false;
  for (const signal of ['SIGINT','SIGTERM']) process.on(signal,async() => {if (exiting) return;exiting=true;await runtime.close();process.exit(0);});
} catch(e) {console.error(e.message);process.exitCode=1;}
