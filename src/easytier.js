import {createSocket} from 'node:dgram';
import {startQuic} from './quic-adapter.js';
import {execFile, spawn} from 'node:child_process';
import {createServer,connect} from 'node:net';
import {createServer as httpServer} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {isIPv4} from 'node:net';
import {startRuntime} from './runtime.js';

const execute = promisify(execFile);
const loopback = '127.0.0.1';
const validPort = n => Number.isInteger(n) && n >= 1024 && n <= 65535;
const isMeshIP = ip => isIPv4(ip) && ip.startsWith('10.203.') && +ip.split('.')[2]<255 && +ip.split('.')[3]>=1 && +ip.split('.')[3]<=253;
const program = name => process.platform === 'win32' ? `${name}.exe` : name;

async function localPort(protocol='tcp') {
  if (protocol==='udp') {
    const socket=createSocket('udp4');
    await new Promise((ok,fail)=>socket.once('error',fail).bind(0,loopback,ok));
    const port=socket.address().port;
    await new Promise(ok=>socket.close(ok));
    return port;
  }
  const server = createServer();
  await new Promise((ok, fail) => server.once('error', fail).listen(0, loopback, ok));
  const port = server.address().port;
  await new Promise(ok => server.close(ok));
  return port;
}

export function validateMeshTarget(url) {
  const dst = new URL(url);
  if (dst.protocol !== 'http:' || !isMeshIP(dst.hostname) || !validPort(+dst.port)
      || dst.username || dst.password || dst.hash) throw Error('目标必须是组网内的 HTTP 服务。');
  return dst;
}

export function meshConfig({ip, seed, udp, secret, port, pluginPort, quic = true, offline = false, direct, automatic = false}, wsPort, directPort) {
  if (!isMeshIP(ip) || !validPort(udp) || !validPort(port)) throw Error('请检查虚拟 IP、UDP 和业务端口。');
  if (pluginPort !== undefined && (!validPort(pluginPort) || pluginPort === port)) throw Error('插件入口端口无效。');
  if (typeof secret !== 'string' || secret.length < 24 || secret.length > 256 || /[\s\x00-\x1f\x7f]/.test(secret))
    throw Error('请输入 24 到 256 位组网密钥，不能含空白字符。');
  const exclusive = direct?.only === true;
  if (exclusive) {
    if (!direct.listen && !directPort) throw Error('Missing direct listener or peer');
  } else if (wsPort) {
    if (!validPort(wsPort)) throw Error('本地 WebSocket 端口无效。');
    seed=`ws://${loopback}:${wsPort}/ictp/seed`;
  } else if (typeof seed !== 'string' || !/^(udp|tcp):\/\/[a-zA-Z0-9.-]+:\d{1,5}$/.test(seed)
      || !validPort(+new URL(seed).port)) throw Error('引导地址示例为 wss://主机/ictp/seed、udp://主机:端口 或 ssh://aliyun。');
  // A network name is visible to the discovery node. Never send it the shared secret.
  const network = 'ictp-' + createHash('sha256').update(secret).digest('hex').slice(0,24);
  const listeners = exclusive ? [] : [`udp://0.0.0.0:${udp}`];
  const peers = exclusive ? [] : [seed];
  if (direct?.listen != null) {
    if (!validPort(direct.listen)) throw Error('Invalid direct listener port');
    listeners.push(`ws://${loopback}:${direct.listen}`);
  }
  if (directPort != null) {
    if (!validPort(directPort)) throw Error('Invalid direct proxy port');
    peers.push(`ws://${loopback}:${directPort}/ictp/seed`);
  }
  return `ipv4 = "${ip}/24"
listeners = ${JSON.stringify(listeners)}
tcp_whitelist = ${JSON.stringify([port,pluginPort].filter(Boolean).map(String))}
udp_whitelist = ${JSON.stringify([automatic ? String(port) : "0"])}
${offline || exclusive ? 'stun_servers = []\ntcp_stun_servers = []' : ''}
${peers.map(uri => '[[peer]]\nuri = '+JSON.stringify(uri)).join('\n')}
[network_identity]
network_name = "${network}"
network_secret = ${JSON.stringify(secret)}
[flags]
bind_device = false
no_tun = true
use_smoltcp = true
disable_upnp = true
${exclusive ? 'private_mode = true\ndisable_udp_hole_punching = true\ndisable_tcp_hole_punching = true' : ''}
enable_ipv6 = false
p2p_only = true
disable_relay_data = true
relay_network_whitelist = ""
enable_quic_proxy = ${!!quic}
disable_quic_input = ${!quic}
`;
}

// EasyTier 2.7.2's own WSS connector skips certificate verification. Terminate
// TLS in Node, validate the remote certificate, and only bridge this WS route.
async function secureDiscovery(seed, direct = false) {
  const allowed = direct ? /^wss:\/\/[a-zA-Z0-9.-]+(?::\d{1,5})?\/ictp\/direct\/[a-zA-Z0-9_-]{1,64}$/ :
    /^wss:\/\/[a-zA-Z0-9.-]+(?::\d{1,5})?\/ictp\/seed$/;
  if (typeof seed !== 'string' || !allowed.test(seed))
    throw Error('Invalid secure WebSocket endpoint');
  const target=new URL(seed);
  if (target.port && !validPort(+target.port)) throw Error('WSS 引导端口无效。');
  target.protocol='https:';
  const sockets=new Set();
  const server=httpServer((req,res)=>{ res.writeHead(404);res.end(); });
  server.on('upgrade',(req,local,head)=>{
    const key=req.headers['sec-websocket-key'];
    if (req.method!=='GET'||req.url!=='/ictp/seed'||req.headers.upgrade?.toLowerCase()!=='websocket'
        ||req.headers.origin||!key||sockets.size>=8) return local.destroy();
    sockets.add(local);
    const upstream=httpsRequest(target,{agent:false,rejectUnauthorized:true,headers:{
      Connection:'Upgrade', Upgrade:'websocket','Sec-WebSocket-Version':'13','Sec-WebSocket-Key':key,
    }});
    const timer=setTimeout(()=>upstream.destroy(),10000);
    local.on('error',()=>local.destroy());
    local.once('close',()=>{clearTimeout(timer);sockets.delete(local);upstream.destroy()});
    upstream.on('error',()=>local.destroy());
    upstream.on('response',res=>{res.destroy();local.destroy()});
    upstream.on('upgrade',(res,remote,initial)=>{
      clearTimeout(timer);
      const accept=res.headers['sec-websocket-accept'];
      if(local.destroyed || res.statusCode!==101 || !accept) {
        remote.destroy();local.destroy();return;
      }
      local.once('close',()=>remote.destroy());
      remote.on('error',()=>local.destroy());
      remote.once('close',()=>local.destroy());
      local.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      if(initial.length)local.write(initial);
      if(head.length)remote.write(head);
      local.pipe(remote).pipe(local);
    });
    upstream.end();
  });
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,loopback,ok));
  return {port:server.address().port,close(){
    server.close();
    server.closeAllConnections();
    for(const socket of sockets)socket.destroy();
  }};
}

// Optional SSH transport for discovery only. SSH uses the user's existing
// host alias and known_hosts. Do not start a prompt or accept a new host key.
async function forwardDiscovery(alias,port) {
  const child = spawn('ssh',['-N','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',
    '-o','ExitOnForwardFailure=yes','-o','ConnectTimeout=7','-o','ServerAliveInterval=15',
    '-o','ServerAliveCountMax=2','-L',`${loopback}:${port}:${loopback}:11010`,alias],
    {stdio:'ignore',windowsHide:true});
  let ended=false;
  child.once('error',()=>{ended=true});
  child.once('close',()=>{ended=true});
  for(let i=0;i<50&&!ended;i++){
    await delay(180);
    const open=await new Promise(resolve=>{
      const socket=connect(port,loopback);
      socket.once('connect',()=>{socket.destroy();resolve(true)});
      socket.once('error',()=>resolve(false));
    });
    if(open&&!ended)return child;
  }
  child.kill();
  throw Error('无法连接 SSH 引导入口。请确认该别名已配置免交互登录，并核对服务器主机密钥。');
}

export async function startMesh(settings) {
  const {ip,quic = true,binDir = process.env.ICTP_ET_BIN || resolve('bin'),onExit} = settings;
  const port = settings.port;
  const advertise = `http://${ip}:${port}`;
  const rpc = `${loopback}:${await localPort()}`;
  const sshAlias = settings.direct?.only ? undefined : /^ssh:\/\/([a-zA-Z0-9][a-zA-Z0-9_.-]{0,79})$/.exec(settings.seed)?.[1];
  const sshPort = sshAlias ? await localPort() : undefined;
  // Runtime port-forward changes require a writable, file-only network config.
  const dir = await mkdtemp(join(tmpdir(),'ictp-mesh-'));
  const file = join(dir,'network.toml');
  const clean = () => rm(dir,{recursive:true,force:true,maxRetries:3});
  let ssh,ws,peerWs,adapter,core;
  let guard;
  try {
    if (settings.direct?.endpoint != null) peerWs=await secureDiscovery(settings.direct.endpoint,true);
    if(!settings.direct?.only && typeof settings.seed==='string' && settings.seed.startsWith('wss://'))ws=await secureDiscovery(settings.seed);
    if (settings.automatic) {
      adapter=await startQuic(join(binDir,program('ictp-quic')),port,()=>{
        adapter=null;
        // Keep the virtual UDP destination reserved until mesh shutdown.
        if (guard || !core || core.exitCode!==null) return;
        guard=createSocket('udp4');
        guard.on('error',()=>{guard=undefined});
        guard.bind(port,loopback);
      }).catch(()=>null);
    }
    const config = meshConfig({...settings,automatic:!!adapter,port,seed:sshAlias?`tcp://${loopback}:${sshPort}`:settings.seed},ws?.port,peerWs?.port);
    await writeFile(file,config,{mode:0o600,flag:'wx'});
    if (sshAlias) ssh=await forwardDiscovery(sshAlias,sshPort);
  }
  catch(error) { await adapter?.close();ws?.close();peerWs?.close();await clean(); throw error; }
  // The Android shell cannot bind EasyTier's RPC socket to a specific interface.
  // Keep the lab-only listener restricted to loopback clients by EasyTier's ACL.
  const emulator = process.platform === 'linux' && process.env.ICTP_ANDROID_LAB === '1';
  const portal = emulator
    ? ['--rpc-portal',rpc.replace(loopback,'0.0.0.0'),'--rpc-portal-whitelist','127.0.0.1/32']
    : ['--rpc-portal',rpc];
  const args = [...portal,'--disable-env-parsing','--config-file',file];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(ET_|ICTP_)/i.test(key)));
  core = spawn(join(binDir,program('easytier-core')),args,{
    windowsHide:true,stdio:'ignore',env,
  });
  let dead = false, closing = false;
  const ended = new Promise(resolve => {
    core.once('error', () => { dead = true; resolve(); });
    core.once('close', () => { dead = true; resolve(); });
  });
  const terminate = () => { if (!dead) core.kill(); ssh?.kill();ws?.close();peerWs?.close(); };
  process.once('exit',terminate);
  async function stop() {
    process.off('exit',terminate);
    terminate();
    const kill = setTimeout(() => { if (!dead) core.kill('SIGKILL'); },2000);
    await ended;
    clearTimeout(kill);
    await adapter?.close();
    guard?.close();
    await clean();
  }
  async function cli(...command) {
    if (dead || closing) throw Error('EasyTier 已停止。');
    const {stdout} = await execute(join(binDir,program('easytier-cli')),
      ['-p',rpc,'-o','json',...command],{env,windowsHide:true,timeout:emulator ? 10000 : 3500});
    return stdout;
  }
  const peers = async () => JSON.parse(await cli('peer'));
  // One loopback listener per remote service. Coalesce concurrent first requests.
  const forwards = new Map();
  async function bind(dst,protocol) {
    if (forwards.size >= 512) throw Error('本次连接的服务数量已达上限。');
    const local = `${loopback}:${await localPort(protocol)}`;
    await cli('port-forward','add',protocol,local,dst);
    return `http://${local}`;
  }
  async function forward(host,remotePort,protocol='tcp') {
    if (!isMeshIP(host) || host === ip || host.slice(0,host.lastIndexOf('.')) !== ip.slice(0,ip.lastIndexOf('.')) || !validPort(remotePort)) throw Error('请选择当前网络中的其他设备。');
    if (dead || closing) throw Error('EasyTier 已停止。');
    const target = `${host}:${remotePort}`;
    const key=protocol+target;
    if (!forwards.has(key)) {
      forwards.set(key,bind(target,protocol).catch(error => { forwards.delete(key); throw error; }));
    }
    return forwards.get(key);
  }
  async function peerFetch(url,init,cert) {
    const dst = validateMeshTarget(url);
    if (dead || closing) throw Error('EasyTier 已停止。');
    let origin = `http://${loopback}:${port}`;
    if (dst.hostname === ip) {
      if (dst.origin !== advertise) throw Error('不能通过虚拟网络访问本机其他端口。');
    } else {
      if(cert){
        if(!adapter || !/^\/peer\/offers\/[a-f0-9]{48}$/.test(dst.pathname))
          throw Error('QUIC is restricted to active download offers');
        const udp=await forward(dst.hostname,+dst.port,'udp');
        origin=await adapter.connect(Number(new URL(udp).port),cert);
      }else origin = await forward(dst.hostname,+dst.port);
    }
    if (dead || closing) throw Error('EasyTier 已停止。');
    return fetch(origin+dst.pathname+dst.search,{...init,redirect:'error'});
  }
  try {
    const until = Date.now()+(emulator ? 27000 : 15000);
    let ready = false;
    while (!dead && Date.now() < until) {
      const rows = await peers().catch(() => []);
      if (rows.some(row => row.ipv4 === ip && row.cost === 'Local')) { ready = true; break; }
      await delay(180);
    }
    if (!ready) throw Error('EasyTier 启动失败。请检查核心组件、引导地址与 UDP 端口。');
    const status = async () => {
      const list=await peers();
      return {
        ip,quic,automatic:!!adapter,mode:adapter?'auto':quic?'quic':'tcp',seedOnline:list.some(row=>row.cost==='p2p'&&!row.ipv4),
        peers:list.filter(row => isMeshIP(row.ipv4) && row.ipv4 !== ip)
          .map(row => ({ip:row.ipv4,name:row.hostname,direct:row.cost === 'p2p',transport:row.tunnel_proto,ms:row.lat_ms,loss:row.loss_rate})),
      };
    };
    let stopped;
    function close() {
      closing = true;
      return stopped ??= stop();
    }
    const mesh = {ip,port,advertise,status,peerFetch,forward,close,cert:()=>adapter?.cert};
    ended.then(async () => {
      if (closing) return;
      try { await close(); } finally { await onExit?.(mesh); }
    });
    return mesh;
  } catch(error) {
    await stop();
    throw error;
  }
}

export async function startMeshDownload(mesh,options) {
  if (options.coordinator && validateMeshTarget(options.coordinator).hostname === mesh.ip)
    throw Error('协作节点与汇聚机需要不同的虚拟 IP。');
  const runtime = await startRuntime({...options,host:loopback,port:options.port ?? mesh.port,
    advertise:mesh.advertise,peerFetch:mesh.peerFetch,pullTransfers:true,adaptiveCert:mesh.cert,meshStatus:mesh.status});
  runtime.localURL = `http://${loopback}:${runtime.port}`;
  runtime.mesh = mesh.status;
  return runtime;
}

// The standalone CLI owns the mesh. Desktop plugins borrow it until stopped.
export async function startEasyTier(options,settings) {
  let runtime,exited=false;
  const port = options.port ?? (options.role === 'agent' ? 8788 : 8787);
  const mesh = await startMesh({...settings,port,onExit:async()=>{
    exited=true;
    if(runtime) {
      await runtime.close();
      settings.onExit?.(runtime,'EasyTier 已退出，下载节点已停止。');
    }
  }});
  try {
    runtime=await startMeshDownload(mesh,options);
    const close=runtime.close;
    runtime.close=async()=>{try{await mesh.close()}finally{await close()}};
    if(exited){await runtime.close();throw Error('EasyTier 已退出。')}
    return runtime;
  } catch(error) { await mesh.close();throw error; }
}
