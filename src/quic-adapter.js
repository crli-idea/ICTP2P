import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';

// One child per network; control messages stay in private process pipes.
export async function startQuic(program, port, onExit) {
  const proc = spawn(program,[String(port)],{windowsHide:true,stdio:['pipe','pipe','ignore']});
  const lines = createInterface({input:proc.stdout});
  let closing=false, tail=Promise.resolve();
  const pending=[];
  function fail(){
    for (const reject of pending.splice(0)) reject(Error('QUIC adapter exited'));
  }
  proc.on('error',fail);
  proc.stdin.on('error',fail);
  proc.once('close',()=>{fail();if(!closing)onExit()});
  function read(){
    return new Promise((ok,no)=>{
      if(proc.exitCode!==null || lines.closed)return no(Error('QUIC unavailable'));
      const timer=setTimeout(()=>{proc.kill();fail()},5000);
      const cleanup=()=>{clearTimeout(timer);lines.off('line',line)};
      const line=value=>{
        cleanup();pending.shift();
        try{ok(JSON.parse(value))}catch(e){no(e)}
      };
      pending.push(e=>{cleanup();no(e)});
      lines.once('line',line);
    });
  }
  async function close(){
    if(closing)return;
    closing=true;
    if(proc.exitCode!==null || proc.signalCode)return;
    const stopped=once(proc,'close').catch(()=>{});
    proc.stdin.end();
    const timer=setTimeout(()=>proc.kill(),750);
    await stopped;
    clearTimeout(timer);
  }
  const routes=new Map();
  try{
    const {cert}=await read();
    if(!cert)throw Error('QUIC initialization failed');
    function connect(localPort,remoteCert){
      const prior=routes.get(localPort);
      if(prior?.cert===remoteCert)return prior.promise;
      if(typeof remoteCert!=='string' || remoteCert.length>2800 || !/^[A-Za-z0-9+/]+={0,2}$/.test(remoteCert))
        throw Error('Invalid download certificate');
      const promise=tail.then(async()=>{
        const reply=read();
        proc.stdin.write(JSON.stringify({port:localPort,cert:remoteCert})+'\n');
        const {port}=await reply;
        if(!Number.isInteger(port)||port<1024||port>65535)throw Error('QUIC route unavailable');
        return 'http://127.0.0.1:'+port;
      });
      tail=promise.catch(()=>{if(routes.get(localPort)?.promise===promise)routes.delete(localPort)});
      routes.set(localPort,{cert:remoteCert,promise});
      return promise;
    }
    return {cert,connect,close};
  }catch(e){proc.kill();throw e}
}
