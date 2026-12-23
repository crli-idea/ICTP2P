// Docker lab adapter between the Linux Go node and the existing download runtime.
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { isIPv4 } from 'node:net';
import { startRuntime } from '../src/runtime.js';
import { startTunnel } from '../src/tunnel.js';
import { writeFile } from 'node:fs/promises';

const {ICTP_DEVICE_ID:id, ICTP_GATEWAY:gateway, ICTP_MODE:mode} = process.env;
if (!['direct','static','managed','app'].includes(mode)) throw Error('Unknown lab mode');
const home = id === 'home';
let host=id;
let child;
let runtime;
let exiting=false;
async function stop(code) {
  if(exiting)return;
  exiting=true;
  child?.kill('SIGTERM');
  await runtime?.close();
  process.exitCode=code;
}
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>stop(0));
if(gateway)execFileSync('ip',['route','replace','default','via',gateway]);
if(mode==='static'||mode==='managed'){
  const args=mode==='static'?['-peers','/data/peers.json']:['-lab-http'];
  child=spawn('/usr/local/lib/ictp/node',args,{stdio:['ignore','pipe','inherit']});
  child.once('exit',()=>stop(1));
  const lines=createInterface({input:child.stdout});
  const {value:ip}=await lines[Symbol.asyncIterator]().next();
  lines.close();
  if(!isIPv4(ip))throw Error('Missing virtual address');
  host=ip;
}
const port=home?8787:8788;
const coordinator=mode==='direct'?'home':'10.203.0.1';
const options={
  id,role:home?'coordinator':'agent',dataDir:'/data',host:mode==='direct'?'0.0.0.0':host,
  port,advertise:`http://${host}:${port}`,allowDownload:!home,
  coordinator:home?undefined:`http://${coordinator}:8787`,
};
if(mode==='app'){
  const origin=process.env.ICTP_CONTROL_URL;
  for(let n=0;n<30;n++){
    if(await fetch(origin+'/health',{signal:AbortSignal.timeout(1000)}).then(r=>r.ok,()=>false))break;
    await new Promise(resolve=>setTimeout(resolve,500));
  }
  runtime=await startTunnel(options,{
    binary:'/usr/local/lib/ictp/ictp-tunnel',dir:'/data',mode:'managed',id,origin,
    token:process.env.ICTP_DEVICE_TOKEN,udp:51820,lab:true,onExit:()=>stop(1),
  });
  await writeFile('/data/local-url',runtime.localURL);
}else runtime=await startRuntime(options);
if (exiting) await runtime.close();
else console.log(`${id} ready at ${runtime.url}`);
