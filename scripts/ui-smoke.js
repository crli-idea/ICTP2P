// Optional browser verification, using installed Chrome/Edge and Node's CDP
// WebSocket support. Start `node scripts/demo.js` first. No npm packages needed.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir,mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve,dirname,basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { request } from '../src/common.js';

const url=process.env.ICTP_UI_URL || 'http://127.0.0.1:8787', token='ictp-local-demo-token-change-me';
const browser=process.env.BROWSER_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const profile=await mkdtemp(join(tmpdir(),'ictp2p-browser-'));
const portServer=createServer();await new Promise(r => portServer.listen(0,'127.0.0.1',r));const port=portServer.address().port;await new Promise(r => portServer.close(r));
const proc=spawn(browser,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check',`--remote-debugging-port=${port}`,`--user-data-dir=${profile}`,url],{windowsHide:true,stdio:'ignore'});
let spawnError;proc.on('error',e => {spawnError=e;});let ws;
async function until(fn,ms=30000) {const deadline=Date.now()+ms;while (Date.now()<deadline) {if (spawnError) throw spawnError;try {const value=await fn();if (value) return value;}catch(e) {if (Date.now()+100>=deadline) throw e;}await delay(100);}throw new Error('Browser check timed out');}
try {
  const targets=await until(async() => {const r=await fetch(`http://127.0.0.1:${port}/json/list`);const t=await r.json();return t.some(t => t.type==='page') && t;});
  ws=new WebSocket(targets.find(t => t.type==='page').webSocketDebuggerUrl);await new Promise((ok,fail) => {ws.addEventListener('open',ok,{once:true});ws.addEventListener('error',fail,{once:true});});
  let sequence=0;const pending=new Map(),errors=[];
  ws.addEventListener('message',event => {const data=JSON.parse(event.data);if (data.id) {const entry=pending.get(data.id);if (entry) {clearTimeout(entry.timer);pending.delete(data.id);data.error ? entry.reject(new Error(data.error.message)):entry.resolve(data.result);}}if (data.method==='Runtime.exceptionThrown') errors.push(data.params.exceptionDetails.text);});
  function cdp(method,params={}) {return new Promise((resolve,reject) => {const id=++sequence,timer=setTimeout(() => {pending.delete(id);reject(new Error('CDP timeout: '+method));},30000);pending.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params}));});}
  async function evaluate(expression) {const r=await cdp('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);return r.result.value;}
  await cdp('Runtime.enable');await cdp('Page.enable');await cdp('Emulation.setDeviceMetricsOverride',{width:1440,height:1100,deviceScaleFactor:1,mobile:false});
  await until(() => evaluate("!!document.getElementById('token')"));
  await evaluate(`document.getElementById('token').value=${JSON.stringify(token)};document.getElementById('login-form').requestSubmit();true`);
  await until(() => evaluate("document.getElementById('login').classList.contains('hidden')"));
  const before=await request(url+'/api/state',token);
  await evaluate("document.getElementById('source').value='http://127.0.0.1:8790/sample.bin';document.getElementById('source').dispatchEvent(new Event('change'));document.getElementById('measure').click();true");
  await until(async() => {const s=await request(url+'/api/state',token);return s.measurement.startedAt>(before.measurement.startedAt || 0) && !s.measurement.running && s.measurement.done>0;},45000);
  const expected=createHash('sha256').update(Buffer.from(await (await fetch('http://127.0.0.1:8790/sample.bin')).arrayBuffer())).digest('hex');
  await evaluate(`document.getElementById('sha256').value=${JSON.stringify(expected)};document.getElementById('download-form').requestSubmit();true`);
  const job=await until(async() => {const s=await request(url+'/api/state',token);if (s.jobs.length<=before.jobs.length) return false;const j=s.jobs.at(-1);if (j?.status==='failed') throw new Error(j.error);return j?.status==='complete' && j;},60000);
  assert.equal(job.sha256,expected);await until(() => evaluate("document.querySelector('.job-status')?.textContent==='已完成'"));
  await mkdir('artifacts',{recursive:true});
  for (const [name,width,height,mobile] of [['desktop',1440,1100,false],['mobile',390,844,true]]) {
    await cdp('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile});await delay(250);
    assert.ok(await evaluate('document.documentElement.scrollWidth <= window.innerWidth+1'),`${name} has horizontal page overflow`);
    const metrics=await cdp('Page.getLayoutMetrics');const shot=await cdp('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip:{x:0,y:0,width,height:Math.ceil(metrics.cssContentSize.height),scale:1}});
    const path=resolve(`artifacts/ui-${name}.png`);await writeFile(path,Buffer.from(shot.data,'base64'));console.log('Screenshot:',path);
  }
  assert.deepEqual(errors,[]);console.log('UI passed: token login, real measurement, download, digest, desktop/mobile layout, no JavaScript exceptions.');
  await cdp('Browser.close').catch(() => {});
} finally {
  ws?.close();if (proc.exitCode===null) proc.kill();await delay(500);
  assert.equal(resolve(dirname(profile)),resolve(tmpdir()));assert.ok(basename(profile).startsWith('ictp2p-browser-'));
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:300}).catch(e => console.error('Browser profile cleanup:',e.message));
}
