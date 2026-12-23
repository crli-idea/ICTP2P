import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {createInterface} from 'node:readline';
import {isIPv4} from 'node:net';
import {startRuntime} from './runtime.js';

export const isMeshIP = ip => isIPv4(ip) && ip.startsWith('10.203.0.') && +ip.split('.')[3] >= 1 && +ip.split('.')[3] <= 253;

export async function publicKey(binary,dir) {
  const {stdout} = await promisify(execFile)(binary,['-data',dir,'-public'],{windowsHide:true,timeout:8000});
  return stdout.trim();
}

// Private key and enrollment credential stay outside of the download API.
export async function startTunnel(options, {binary,dir,mode,id,origin,token,udp,peers,lab=false,onExit}) {
  const port=options.port ?? (options.role==='agent'?8788:8787);
  if (![port,udp].every(n=>Number.isInteger(n)&&n>=1024&&n<=65535)) throw Error('检查业务端口和 UDP 端口。');
  if (options.coordinator) {
    const u=new URL(options.coordinator);
    if (u.protocol!=='http:' || !isMeshIP(u.hostname) || +u.port<1024) throw Error('请输入隧道内的汇聚机地址和端口。');
  }
  const child=spawn(binary,['-data',dir,...(lab?['-lab-http']:[])],{windowsHide:true,stdio:'pipe'});
  const lines=createInterface({input:child.stdout});
  const first=lines[Symbol.asyncIterator]().next();
  let stopped=false, runtime,reason='';
  const ended=new Promise(resolve=>{
    child.once('error',()=>{reason='无法启动隧道组件。';resolve()});
    child.once('close',resolve);
  });
  child.stdin.on('error',()=>child.kill());
  child.stderr.on('data',buf=>{
    const msg=buf.toString();
    if (msg.includes('UDP port')) reason='UDP 端口已被占用，请更换端口。';
    else if (/HTTP 401|HTTP 409/.test(msg)) reason='设备凭证或已绑定的公钥不匹配。';
    else if (msg.includes('Control unreachable')) return;
    else reason=mode==='static'?'检查本机虚拟 IP、对端公钥和 UDP 地址。':'无法注册设备，请检查 Control 地址、证书和设备信息。';
  });
  const timeout=setTimeout(()=>child.kill(),12000);
  try {
    child.stdin.write(JSON.stringify({mode,id,port,udp,origin,token,static:peers})+'\n');
    const line=await Promise.race([first,ended.then(()=>null)]);
    clearTimeout(timeout);
    if (!line?.value) throw Error(reason||'隧道启动失败，请检查网络配置。');
    const {ip,bridge,secret}=JSON.parse(line.value);
    if(!isMeshIP(ip)||!/^127\.0\.0\.1:\d+$/.test(bridge)||!secret) throw Error('隧道地址无效。');
    const advertise=`http://${ip}:${port}`;
    if (options.coordinator && new URL(options.coordinator).hostname===ip) throw Error('协作节点和汇聚机不能使用同一个虚拟 IP。');
    let local;
    const peerFetch=async(url,init)=>{
      const dst=new URL(url);
      if(dst.protocol!=='http:' || !isMeshIP(dst.hostname) || +dst.port<1024 || child.exitCode!==null || child.signalCode)
        throw Error('对端不在当前下载隧道内。');
      const self=dst.origin===advertise;
      const headers=new Headers(init.headers);
      if (!self) {
        headers.set('x-ictp-peer',dst.host);
        headers.set('x-ictp-bridge',secret);
      }
      return fetch((self?local:`http://${bridge}`)+dst.pathname+dst.search,{...init,headers,redirect:'error'});
    };
    runtime=await startRuntime({...options,host:'127.0.0.1',port:0,advertise,peerFetch,
      onBound(n){local=`http://127.0.0.1:${n}`;child.stdin.write(`${n}\n`)}});
    const close=runtime.close;
    runtime.localURL=local;
    runtime.close=async()=>{
      stopped=true;
      try {await close()} finally {
        child.stdin.end();
        const kill=setTimeout(()=>child.kill(),2000);
        await ended;
        clearTimeout(kill);
      }
    };
    ended.then(async()=>{
      if(stopped)return;
      await close();
      onExit?.(runtime,reason||'下载隧道已退出。');
    });
    return runtime;
  } catch(error) {
    child.kill();
    throw error;
  } finally {
    lines.close();
    clearTimeout(timeout);
  }
}
