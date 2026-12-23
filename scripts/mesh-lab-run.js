import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {resolve} from 'node:path';

const modes = ['direct','static','managed','app'];
const selected = process.argv.slice(2);
if (selected.some(mode => !modes.includes(mode))) throw Error('Expected direct, static, managed or app');
const nodes = ['home','peer-a'];
const binary = '/usr/local/lib/ictp/node';

function configureStatic(compose) {
  const run = (node,entrypoint,...args) => ['run','--no-deps','--rm','-T','--entrypoint',entrypoint,node,...args];
  const peers = nodes.map((id,i) => ({
    id,ip:`10.203.0.${i+1}`,endpoint:`172.30.80.${10+i}:51820`,
    publicKey:compose(run(id,binary,'-public')),
  }));
  for (const [i,{id,ip}] of peers.entries()) {
    const write = "const fs=require('node:fs');fs.writeFileSync('/data/peers.json',fs.readFileSync(0),{mode:0o600})";
    compose(run(id,'node','-e',write),JSON.stringify({id,ip,peers:[peers[1-i]]}));
  }
}

async function test(mode) {
  const managed = mode === 'managed'||mode==='app';
  const project = `ictp-mesh-${mode}-${randomUUID().slice(0,8)}`;
  const flags = ['compose','-p',project,'-f',managed?'compose.mesh-lab.yaml':'compose.direct-lab.yaml'];
  if (mode === 'static') flags.push('-f','compose.static-lab.yaml');
  if (mode === 'app') {
    flags.push('-f','compose.app-lab.yaml');
    execFileSync('docker',['run','--rm','-v',`${process.cwd()}:/app:ro`,'-v',`${resolve('artifacts/mesh-linux')}:/dist`,
      '-v','ictp-go-mod:/go/pkg/mod','-v','ictp-go-build:/root/.cache/go-build','-e','GOOS=linux',
      'golang:1.27.3-alpine','sh','/app/desktop/tunnel/build.sh'],{stdio:'inherit'});
  }
  const compose = (args,input) => execFileSync('docker',[...flags,...args],{
    input,encoding:'utf8',stdio:'pipe',timeout:260000,
  }).trim();
  const service = (name,...args) => compose(['exec','-T',name,...args]);
  const running = () => compose(['ps','--services','--status','running']).split(/\s+/).sort();
  const wg = (name,field) => service(name,'wg','show','wg0',field);
  console.log(`Starting ${mode} (${project})`);
  try {
    if (mode === 'static') configureStatic(compose);
    compose(['up','-d','--no-build']);
    if (!managed) {
      assert.deepEqual(running(),nodes);
      serviceOrigin();
    }
    let peerKey = '';
    if (mode === 'direct'||mode==='app') {
      for (const node of nodes) {
        assert.doesNotMatch(service(node,'ip','-o','link','show'),/\bwg0\b/);
      }
      if(mode==='app'){
        service('home','node','--input-type=module','-e',`
          import {readFileSync} from 'node:fs';
          for(let i=0;i<90;i++){
            try{
              const url=readFileSync('/data/local-url','utf8');
              const state=await fetch(url+'/api/state',{headers:{authorization:'Bearer '+process.env.ICTP_TOKEN}}).then(r=>r.json());
              if(state.nodes.filter(n=>n.online).length===2)process.exit(0);
            }catch{}
            await new Promise(r=>setTimeout(r,1000));
          }
          throw Error('Timed out waiting for tunnel registration');
        `);
      }
    } else {
      const deadline = Date.now()+90000;
      while (true) {
        try {
          peerKey = wg('peer-a','public-key');
          const homeKey = wg('home','public-key');
          const connected = (id,key) => wg(id,'latest-handshakes').split('\n')
            .some(line => line.startsWith(key+'\t') && Number(line.split('\t')[1]) > 0);
          if (connected('home',peerKey) && connected('peer-a',homeKey)) break;
        } catch (error) {
          if (!String(error.stderr).includes('No such device')) throw error;
        }
        if (Date.now() > deadline) throw Error('Direct WireGuard handshake timed out');
        await delay(700);
      }
    }
    if (managed) {
      const endpoints = wg('control','endpoints');
      for (const [i,name] of ['gateway-home','gateway-peer'].entries()) {
        const rules = service(name,'nft','list','table','ip','wan_nat');
        assert.doesNotMatch(rules,/dnat to/);
        assert.match(rules,/udp sport 51820 counter packets [1-9]/);
        assert.ok(endpoints.includes(`198.18.1.${101+i}:51820`));
      }
      compose(['stop','-t','2','control']);
      assert.ok(!running().includes('control'));
      console.log('Peer handshake across both NATs verified. Control stopped before measurement and download.');
      await delay(6000);
    }
    console.log(service('home','node','scripts/mesh-lab-check.js',peerKey));
    assert.ok(!running().includes('control'));
  } catch (error) {
    console.error(compose(['logs','--no-color','--tail','15']));
    throw error;
  } finally {
    compose(['down','-v','-t','2']);
  }

  function serviceOrigin() {
    // A local fixture on the worker keeps the lab at exactly two containers.
    compose(['exec','-T','-d','peer-a','node','scripts/container-lab-origin.js']);
  }
}

execFileSync('docker',['build','-f','scripts/mesh.Dockerfile','-t','ictp2p-node:mesh','.'],{stdio:'inherit'});
for (const mode of selected.length ? selected : modes) await test(mode);
