import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { startRuntime } from '../src/runtime.js';
import { RateGate } from '../src/common.js';

const token='ictp-local-demo-token-change-me', data=randomBytes(12*1024**2), hash=createHash('sha256').update(data).digest('hex');
const origin=createServer(async(req,res) => {
  if (req.url !== '/sample.bin') {res.writeHead(404);res.end();return;}
  const range=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
  if (!range) {res.writeHead(200,{'content-length':data.length});res.end(data);return;}
  const start=Number(range[1]),end=Number(range[2]);
  if (end>=data.length || start>end) {res.writeHead(416);res.end();return;}
  res.writeHead(206,{'content-range':`bytes ${start}-${end}/${data.length}`,'content-length':end-start+1,'accept-ranges':'bytes',etag:`"${hash}"`});
  const gate=new RateGate(12);
  try {for (let i=start;i<=end;i+=65536) {if (res.destroyed) break;const block=data.subarray(i,Math.min(i+65536,end+1));await gate.take(block.length);if (!res.write(block)) await once(res,'drain');}res.end();}catch {res.destroy();}
});
const running=[];
try {
  origin.listen(8790,'127.0.0.1');await once(origin,'listening');
  const home=await startRuntime({role:'coordinator',id:'demo-home',name:'本机 · 聚合',port:8787,dataDir:resolve('demo-data/home'),token,allowDownload:false,upMbps:100,downMbps:100});running.push(home);
  for (const [id,name,port] of [['demo-east','异地节点 · 东',8788],['demo-west','异地节点 · 西',8789]]) running.push(await startRuntime({role:'agent',id,name,port,dataDir:resolve(`demo-data/${id}`),coordinator:home.url,token,upMbps:40,downMbps:50}));
  console.log(`\n演示节点已启动（所有数据传输、测速都真实执行）\n控制台: ${home.url}\n访问令牌: ${token}\n测试下载地址: http://127.0.0.1:8790/sample.bin\n预期 SHA-256: ${hash}\n\n源站每连接限速 12 Mbps，两个下载节点可共同取回不同文件块。\nCtrl+C 停止。`);
  let stopping=false;const stop=async() => {if (stopping) return;stopping=true;for (const app of running) await app.close();origin.closeAllConnections();origin.close();process.exit(0);};
  process.on('SIGINT',stop);process.on('SIGTERM',stop);
} catch(e) {console.error(e.message);for (const app of running) await app.close();origin.close();process.exitCode=1;}
