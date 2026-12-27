import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { equalToken, identifier, invariant, json, loadJSON, publicError, peerRequest, Store, endpoint } from './common.js';
import { AdaptiveTransfers } from './adaptive.js';
import { Peer } from './peer.js';
import { Coordinator } from './coordinator.js';

const webDir=fileURLToPath(new URL('../web/',import.meta.url));
const assets=new Map([['/',['index.html','text/html; charset=utf-8']],['/app.js',['app.js','text/javascript; charset=utf-8']],['/style.css',['style.css','text/css; charset=utf-8']]]);
export async function startRuntime(options={}) {
  const role=options.role || 'coordinator';invariant(['coordinator','agent'].includes(role),'Unknown role');
  const dataDir=resolve(options.dataDir || 'data'), host=options.host || '127.0.0.1';await mkdir(dataDir,{recursive:true});
  const identityStore=new Store(join(dataDir,'identity.json')), identity=await loadJSON(identityStore.path,{});
  const token=options.token || process.env.ICTP_TOKEN || identity.token || (role === 'coordinator' ? randomBytes(24).toString('hex') : '');
  invariant(token.length >= 16,'Provide a shared token of at least 16 characters via ICTP_TOKEN or --token');
  const id=identifier(options.id || identity.id || randomUUID());
  if (identity.id !== id || identity.token !== token) await identityStore.save({id,token});
  const config={id,token,role,dataDir,host,name:options.name || (role === 'coordinator' ? '聚合主机':'下载节点'),upMbps:options.upMbps ?? 100,downMbps:options.downMbps ?? 300,allowDownload:options.allowDownload !== false,coordinator:options.coordinator ? endpoint(options.coordinator) : undefined};
  invariant(config.upMbps >= 0.01 && config.upMbps <= 100000 && config.downMbps >= 0.01 && config.downMbps <= 100000,'Bandwidth limits must be between 0.01 and 100000 Mbps');
  invariant(role !== 'agent' || config.coordinator,'Agent requires --coordinator');
  config.peerFetch=options.peerFetch ?? ((url,init) => fetch(url,{...init,redirect:'error'}));
  config.pullTransfers=options.pullTransfers===true;
  if (config.pullTransfers && options.adaptiveCert?.() && options.meshStatus)
    config.adaptive=new AdaptiveTransfers(options.adaptiveCert,options.meshStatus);
  const coordinator=role === 'coordinator' ? new Coordinator(config) : null;
  const peer=new Peer(config,coordinator ? event => coordinator.event(event) : undefined);await peer.init();
  const server=createServer({maxHeaderSize:32768},async(req,res) => {
    res.setHeader('x-content-type-options','nosniff');res.setHeader('x-frame-options','DENY');res.setHeader('referrer-policy','no-referrer');
    try {
      const url=new URL(req.url,'http://localhost'), path=url.pathname;
      if (req.method === 'GET' && path === '/health') {json(res,{ok:true,role});return;}
      if (coordinator && req.method === 'GET' && assets.has(path)) {
        const [file,type]=assets.get(path);res.setHeader('content-security-policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
        res.writeHead(200,{'content-type':type,'cache-control':'no-cache'});res.end(await readFile(join(webDir,file)));return;
      }
      invariant(equalToken(req.headers.authorization,`Bearer ${token}`),'Invalid or missing access token',401);
      if (await peer.handle(req,res,path)) return;
      if (coordinator && await coordinator.handle(req,res,path,url.searchParams)) return;
      json(res,{error:'Not found'},404);
    } catch(e) {
      if (res.headersSent) res.destroy(); else json(res,{error:publicError(e),...(e.failedLink ? {failedLink:e.failedLink}:{})},e.status || 500);
    }
  });
  server.requestTimeout=240000;server.headersTimeout=30000;
  await new Promise((ok,fail) => {server.once('error',fail);server.listen(options.port ?? (role === 'coordinator' ? 8787:8788),host,ok);});
  const port=server.address().port;
  if (!options.advertise && !['127.0.0.1','localhost','::1'].includes(host)) {await new Promise(r => server.close(r));throw new Error('Binding to a network interface requires --advertise with an address reachable by the other peers');}
  config.url=endpoint(options.advertise || `http://127.0.0.1:${port}`);
  config.connectionId=randomUUID();
  try {
    await options.onBound?.(port);
    if (coordinator) await coordinator.init(peer);
  } catch(error) {
    server.closeAllConnections();
    server.close();
    throw error;
  }
  let registered=false;
  let heartbeat;
  const register=async() => {
    try {await peerRequest(config,config.coordinator+'/api/register',{body:peer.info(),timeout:4000});registered=true;}
    catch(e) {
      registered=false;
      config.connectionId=randomUUID();
      console.error('Registration:',publicError(e));
    }
  };
  if (!coordinator) {await register();heartbeat=setInterval(register,5000);heartbeat.unref();}
  let closed=false;
  return {config,peer,coordinator,server,url:config.url,port,
    get registered() {return registered;},
    async close() {
      if (closed) return;closed=true;clearInterval(heartbeat);await coordinator?.stop();await peer.stop();
      server.closeAllConnections();await new Promise(r => server.close(r));await peer.sink.store.chain.catch(() => {});
    },
  };
}
