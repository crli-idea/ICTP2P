import http from 'node:http';
import os from 'node:os';
import {isIPv4} from 'node:net';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readFile,writeFile,rename,mkdir,access} from 'node:fs/promises';
import {randomBytes,createHash} from 'node:crypto';
import {startRuntime} from './src/runtime.js';
import {startEasyTier} from './src/easytier.js';
import {isMeshIP,publicKey as tunnelKey,startTunnel} from './src/tunnel.js';
import {equalToken,jsonBody,json,loadJSON} from './src/common.js';

const dir=dirname(fileURLToPath(import.meta.url));
const bin=name=>join(dir,'bin',name);
const system=name=>join(process.env.SystemRoot,'System32',name);
const base=join(process.env.LOCALAPPDATA,'ICTP2P');
const ssh=join(os.homedir(),'.ssh');
const sysSSH=join(process.env.ProgramData,'ssh');
const panelKey=randomBytes(32).toString('base64url');
const exec=promisify(execFile);
const execute=async(file,args,timeout=12000)=>(await exec(file,args,{windowsHide:true,timeout,maxBuffer:4*1024*1024})).stdout.trim();
const ts=(...args)=>execute(bin('tailscale.exe'),args,5000);
const exists=path=>access(path).then(()=>true,()=>false);
const text=path=>readFile(path,'utf8').catch(()=> '');
const cfg=join(base,'settings.json');
await mkdir(base,{recursive:true});
const options=await loadJSON(cfg,{origin:'',role:'coordinator',port:8787,coordinator:'',up:100,down:300,allow:true});
if(options.origin==='https://hs.1663543.xyz')options.origin='';
options.mode??=options.coordinator||await exists(join(base,options.role,'identity.json'))?'tailscale':'direct';
options.profiles??={tailscale:{coordinator:options.coordinator}};
const tunnelBin=bin('ictp-tunnel.exe');
const dataDirFor=(mode,role)=>mode==='tailscale'?join(base,role):join(base,mode,role);
const privateIP=ip=>isIPv4(ip)&&/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/.test(ip);
function addresses(){
  return Object.entries(os.networkInterfaces()).flatMap(([name,list])=>list
    .filter(a=>a.family==='IPv4'&&privateIP(a.address))
    .map(a=>({name,ip:a.address,local:a.internal})))
    .sort((a,b)=>Number(a.local)-Number(b.local));
}
const save=async()=>{await writeFile(cfg+'.new',JSON.stringify(options));await rename(cfg+'.new',cfg)};
const service=async name=>{
  try{
    const output=await execute(system('sc.exe'),['query',name]);
    return /:\s+4\s+RUNNING/i.test(output)?'running':'stopped';
  }catch(e){return e.code===1060?'missing':'unknown'}
};
const tailIP=ip=>/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(ip);
function fail(msg){throw new Error(msg)}
function fingerprint(value){
  const m=/^ssh-ed25519 (AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43})(?:\s|$)/.exec(value.trim());
  return m?'SHA256:'+createHash('sha256').update(Buffer.from(m[1],'base64')).digest('base64').replace(/=+$/,''):'';
}
let runtime,activeJoin,joinError='',downloadError='',changing=false,quitting=false;
async function network(){
  const [state,status,pref,path]=await Promise.all([
    service('Tailscale'),ts('status','--json').then(JSON.parse).catch(()=>({})),
    ts('debug','prefs').then(JSON.parse).catch(()=>({})),
    execute(system('reg.exe'),['query','HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tailscale','/v','ImagePath']).catch(()=> '')
  ]);
  const ip=status.Self?.TailscaleIPs?.find(tailIP);
  const online=!!ip && status.BackendState==='Running';
  const origin=pref.ControlURL?.replace(/\/$/,'')||'';
  const peers=Object.values(status.Peer||{}).map(n=>({
    name:n.HostName,ip:n.TailscaleIPs?.find(tailIP),online:n.Online,
    path:!online||!n.Active?'':n.CurAddr?'direct':n.PeerRelay?'peer':n.Relay?'derp':'',
    region:n.Active&&!n.CurAddr&&!n.PeerRelay?n.Relay:''
  }));
  return {state,managed:/\\ICTP2P\\Network\\tailscaled\.exe/i.test(path),ip,online,origin,
    backend:status.BackendState,owner:status.User?.[status.Self?.UserID]?.LoginName,
    name:status.Self?.HostName||os.hostname(),peers,joining:!!activeJoin,joinError};
}
async function snapshot(){
  const [net,sshd,sshdConfig,config,origin,publicKey,client,targets]=await Promise.all([
    network(),service('sshd'),text(join(sysSSH,'sshd_config')),text(join(ssh,'config')),
    text(join(ssh,'ictp','server')),execute(bin('ictp-ssh.exe'),['public']).catch(()=> ''),
    exists(system('OpenSSH/ssh.exe')),text(join(ssh,'ictp','targets.conf'))]);
  const ca=/^\s*TrustedUserCAKeys\s+([^\r\n]+)/im.exec(sshdConfig);
  const managed=sshdConfig.includes('# ICTP2P desktop begin');
  const caPub=ca?await text(join(sysSSH,managed?'ictp-desktop-ca.pub':'ictp-ca.pub')):'';
  const matches=[...targets.matchAll(/^Match originalhost (\S+) user (\S+) exec /gm)].map(m=>m[2]+'@'+m[1]);
  return {options,net,addresses:addresses(),downloadError,account:os.userInfo().username,client,
    out:{fingerprint:fingerprint(publicKey),origin,auto:/^Include ictp\/auto\.conf\s*$/mi.test(config)&&await exists(join(ssh,'ictp','ictp-ssh.exe')),matches},
    incoming:{sshd,managed,trust:!!ca,fingerprint:fingerprint(caPub),scope:sshdConfig.match(/^Match User (\S+) Address 100\.64\./mi)?.[1]},
    download:runtime?{url:runtime.url,localURL:runtime.localURL||runtime.url,role:runtime.config.role,peer:runtime.config.coordinator,
      mode:options.mode,registered:runtime.registered,active:runtime.peer.tasks.size,
      mesh:await runtime.mesh?.().catch(()=>null)}:null};
}
async function admin(verb,...args){
  try{await execute(join(dir,'..','ICTP2P.exe'),[verb,...args],660000)}
  catch {fail('操作未完成。请查看 Windows 提示，确认管理员授权后再试。')}
}
async function joinNetwork(){
  if(!options.origin)fail('请先在网络设置中填写可用的 Headscale 地址。');
  const net=await network();
  if(net.online||activeJoin)fail('已经连接或正在等待入网。');
  if(net.state!=='running')fail('请先启动组网服务。');
  if(net.ip&&net.origin!==options.origin)fail('已有其他网络的身份，请在原客户端确认并切换账户。');
  const args=net.ip?['up','--timeout=90s']:['up','--login-server='+options.origin,'--timeout=120s',...(net.managed?['--unattended']:[])];
  joinError='';
  const child=spawn(bin('tailscale.exe'),args,{windowsHide:true,stdio:'ignore'});
  activeJoin=child;
  child.on('error',()=>{joinError='组网程序无法启动';activeJoin=null});
  child.on('exit',code=>{if(code)joinError='未完成入网，请检查服务地址和设备审批。';activeJoin=null});
}
async function toggleAuto(enabled){
  const file=join(ssh,'config'),old=await readFile(file,'utf8');
  const line=/^Include ictp\/auto\.conf\r?\n/m;
  if(!await exists(join(ssh,'ictp','auto.conf')))fail('请先登记来源公钥。');
  if(line.test(old)===enabled)return;
  const next=enabled?'Include ictp/auto.conf\n'+old:old.replace(line,'');
  const backup=join(ssh,'ictp','config.backup-'+Date.now());
  await writeFile(backup,old,{flag:'wx',mode:0o600});
  await writeFile(backup+'.tmp',next,{flag:'wx',mode:0o600});
  if(await readFile(file,'utf8')!==old)fail('配置已被其他程序修改，请刷新。');
  await rename(backup+'.tmp',file);
}
async function startDownload(o){
  if(runtime)fail('下载节点已在运行。');
  const {role,port,up,down,allow,mode='tailscale'}=o;
  if(!['direct','static','managed','tailscale','easytier'].includes(mode))fail('请选择连接方式。');
  if(!['coordinator','agent'].includes(role)||!Number.isInteger(port)||port<1024||port>65535||
    ![up,down].every(n=>Number.isFinite(n)&&n>=0.01&&n<=100000))fail('检查端口和带宽数值。');
  const profile=options.profiles[mode]||{};
  const dataDir=dataDirFor(mode,role);
  const saved=await loadJSON(join(dataDir,'identity.json'),{});
  const tunnel=['static','managed','easytier'].includes(mode);
  let ip,setup;
  const prefs={};
  if(mode==='tailscale'){
    const net=await network();
    if(!net.online||net.origin!==options.origin)fail('请先连接所选虚拟网络。');
    ip=net.ip;
  }else if(mode==='direct'){
    if(!addresses().some(a=>a.ip===o.address))fail('请选择本机当前可用的局域网地址。');
    ip=prefs.address=o.address;
  }else{
    prefs.udp=o.udp;
    setup={binary:tunnelBin,dir:join(base,mode),mode,udp:o.udp,onExit:(stopped,message)=>{
      if(runtime===stopped){runtime=null;downloadError=message}
    }};
    if(mode==='easytier'){
      Object.assign(prefs,{ip:o.ip,seed:o.seed,quic:o.quic!==false});
      Object.assign(setup,prefs,{secret:o.meshSecret,binDir:bin('')});
    }else if(mode==='static'){
      if(!isMeshIP(o.ip)||!isMeshIP(o.peerIP)||o.ip===o.peerIP)fail('本机和对端需要不同的虚拟 IP，范围是 10.203.0.1 到 10.203.0.253。');
      if(![o.peerKey,o.endpoint].every(v=>typeof v==='string'&&v.length<100))fail('请检查对端地址和公钥。');
      Object.assign(prefs,{ip:o.ip,peerIP:o.peerIP,peerKey:o.peerKey,endpoint:o.endpoint});
      setup.id='node-'+o.ip.split('.')[3];
      setup.peers={id:setup.id,ip:o.ip,peers:[{id:'node-'+o.peerIP.split('.')[3],ip:o.peerIP,publicKey:o.peerKey,endpoint:o.endpoint}]};
    }else{
      const u=new URL(o.control);
      if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash||u.pathname!=='/')fail('请填写 Go Control 的 HTTPS 地址。');
      if(!/^[a-zA-Z0-9_-]{1,80}$/.test(o.deviceID)||typeof o.credential!=='string'||o.credential.length<16)fail('请填写设备 ID 和独立设备凭证。');
      prefs.control=setup.origin=u.origin;
      prefs.deviceID=setup.id=o.deviceID;
      setup.token=o.credential;
    }
  }
  let coordinator='',token=role==='agent'?(o.token||saved.token):saved.token;
  if(role==='agent'){
    const target=new URL(o.coordinator);
    const allowed=mode==='direct'?privateIP:tunnel?isMeshIP:tailIP;
    if(target.protocol!=='http:'||!allowed(target.hostname)||target.username||target.password||target.pathname!=='/'||target.search||target.hash||
      +target.port<1024||(target.hostname===ip&&+target.port===port)||(mode==='static'&&target.hostname!==o.peerIP))
      fail('请填写当前连接方式下可达的汇聚机地址和端口。');
    coordinator=target.origin;
    if(!token||token.length<16||(!o.token&&(coordinator!==profile.coordinator||tunnel)))fail('首次连接、更换汇聚机或使用下载隧道时请填写下载令牌。');
    if(!tunnel){
      const probe=await fetch(coordinator+'/peer/info',{headers:{Authorization:`Bearer ${token}`},redirect:'error',signal:AbortSignal.timeout(4500)}).catch(()=>null);
      if(!probe?.ok)fail('无法连接汇聚机，请确认端口、下载令牌和防火墙。');
    }
    prefs.coordinator=coordinator;
  }
  const config={role,port,coordinator,token,dataDir,name:os.hostname(),upMbps:up,downMbps:down,allowDownload:!!allow};
  runtime=mode==='easytier'?await startEasyTier(config,setup):
    tunnel?await startTunnel(config,setup):await startRuntime({...config,host:ip,advertise:`http://${ip}:${port}`});
  downloadError='';
  options.profiles[mode]={...profile,...prefs};
  Object.assign(options,{role,mode,port,up,down,allow:!!allow});
  try{await save()}catch(e){await runtime.close();runtime=null;throw e}
}
async function action(name,body){
  switch(name){
    case 'state':return snapshot();
    case 'quit':setTimeout(shutdown,100);return {};
    case 'settings':{
      const u=new URL(body.origin);
      if(u.protocol!=='https:'||u.username||u.password||u.pathname!=='/'||u.search||u.hash)fail('请填写 HTTPS 服务器地址。');
      const current=await network();
      if((current.online&&current.origin!==u.origin)||activeJoin||(runtime&&options.mode==='tailscale'))fail('请先停止虚拟网络下载并断开当前网络。');
      options.origin=u.origin;await save();return {};
    }
    case 'network':case 'start':case 'remove':case 'client':case 'openssh':
      if(name==='remove'&&runtime&&options.mode==='tailscale')fail('请先停止下载节点。');
      await admin(name);return {};
    case 'connect':await joinNetwork();return {};
    case 'disconnect':
      if(runtime&&options.mode==='tailscale')fail('请先停止下载节点。');
      activeJoin?.kill();await ts('down');joinError='';return {};
    case 'enroll':{
      const net=await network();
      if(!net.online||net.origin!==options.origin)fail('请先连接所选虚拟网络。');
      let code=String(body.code||'').trim();
      if(!/^[A-Za-z0-9]{20,80}$/.test(code)){
        const match=code.match(/setup '([^']+)' '([^']+)' '([A-Za-z0-9]{20,80})'/);
        if(!match||match[1]!==options.origin||match[2]!==net.ip)fail('请粘贴本机的一次性安装命令或安装码。');
        code=match[3];
      }
      try{return {message:await execute(bin('ictp-ssh.exe'),['setup',options.origin,net.ip,code],20000)}}
      catch(e){fail(e.stderr?.trim()||'登记失败，请重新生成安装命令。')}
      break;
    }
    case 'auto':await toggleAuto(!!body.enabled);return {};
    case 'sync':await execute(join(ssh,'ictp','ictp-ssh.exe'),['sync']);return {};
    case 'trust':{
      const key=String(body.key||'').trim();
      if(!fingerprint(key)||!/^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/.test(body.account))fail('请检查目标系统账号和 Ed25519 CA 公钥。');
      await admin('trust',body.account,key.split(' ')[1]);return {};
    }
    case 'untrust':await admin('untrust');return {};
    case 'public':return {key:await tunnelKey(tunnelBin,join(base,'static'))};
    case 'download':await startDownload(body);return {};
    case 'stop':await runtime?.close();runtime=null;return {};
    case 'token':if(!runtime?.coordinator)fail('请先运行汇聚节点。');return {token:runtime.config.token};
    case 'folder':{
      const folder=join(dataDirFor(options.mode,options.role),'downloads');
      await mkdir(folder,{recursive:true});
      spawn(join(process.env.SystemRoot,'explorer.exe'),[folder],{detached:true,stdio:'ignore'}).unref();
      return {};
    }
    default:fail('无法识别的操作。');
  }
}
const assets=new Map([['/','index.html'],['/main.js','main.js'],['/main.css','main.css']]);
const server=http.createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Content-Security-Policy',"default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  const host='127.0.0.1:'+server.address().port;
  if(req.headers.host!==host || (req.headers.origin&&req.headers.origin!=='http://'+host))return json(res,{},403);
  if(req.method==='GET'&&assets.has(req.url)){
    const file=assets.get(req.url);
    res.setHeader('Content-Type',({'main.css':'text/css','main.js':'application/javascript'})[file]||'text/html; charset=utf-8');
    return res.end(await readFile(join(dir,'panel',file)));
  }
  if(req.method!=='POST'||!req.url.startsWith('/api/')||!equalToken(req.headers.authorization,'Bearer '+panelKey))return json(res,{},403);
  const name=req.url.slice(5);
  const mutating=name!=='state';
  if(mutating&&changing)return json(res,{error:'另一个操作还在进行。'},409);
  if(mutating)changing=true;
  try{json(res,await action(name,await jsonBody(req,8192)))}
  catch(error){
    const msg=error.code==='EADDRINUSE'?'端口已占用，请换一个端口。':
      error.cmd||error.code?'操作失败，请检查服务状态和输入。':error.message;
    json(res,{error:msg},400);
  }finally{if(mutating)changing=false}
});
async function shutdown(){
  if(quitting)return;
  quitting=true;
  activeJoin?.kill();
  setTimeout(()=>process.exit(0),7000).unref();
  server.close();
  try{await runtime?.close()}finally{process.exit(0)}
}
const parent=Number(process.env.ICTP_PANEL_PARENT);
if(parent)setInterval(()=>{try{process.kill(parent,0)}catch{shutdown()}},3000).unref();
server.listen(0,'127.0.0.1',()=>console.log(`http://127.0.0.1:${server.address().port}/#${panelKey}`));
