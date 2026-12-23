// Two disposable Linux endpoints. No published ports or public relay access.
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const image='lscr.io/linuxserver/openssh-server@sha256:a4fbc36e47f31ff1c2283d010e71f8b6579e546b4cba90dde14610eeb710dc05';
const archive=resolve('artifacts/iroh-dumbpipe.tar.gz');
const digest='579cca9f0a52fe5ffff4e5872afa70c5d7c35f9400e271d5fdfc2f2eb0799d46';
const url='https://github.com/n0-computer/dumbpipe/releases/download/v0.40.4/dumbpipe-v0.40.4-linux-x86_64.tar.gz';
mkdirSync('artifacts',{recursive:true});
if(!existsSync(archive))execFileSync('curl',['-fLsS','--max-time','90','--retry','2','-o',archive,url]);
assert.equal(createHash('sha256').update(readFileSync(archive)).digest('hex'),digest,'unexpected dumbpipe archive');
const tmp=mkdtempSync(resolve('artifacts/iroh-ssh-'));
const network='ictp-iroh-'+randomUUID().slice(0,8);
const client=network+'-a',server=network+'-b';
const docker=(args,input)=>execFileSync('docker',args,{encoding:'utf8',stdio:'pipe',input,timeout:120000}).trim();
const run=(name,...args)=>docker(['exec',name,...args]);
const write=(name,path,data)=>docker(['exec','-i',name,'tee',path],data+'\n');
const started=[];
let created=false;

const sshdConfig=`ListenAddress 127.0.0.1
Port 2222
HostKey /lab/host
TrustedUserCAKeys /lab/issuer.pub
AuthorizedKeysFile none
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthenticationMethods publickey
PermitRootLogin no
AllowUsers tester
DisableForwarding yes
LogLevel VERBOSE`;

function forward(name,...args){
  // dumbpipe prints the secret if it generates its own. Keep all keys in
  // the isolated container. Only the public ticket is passed to the peer.
  docker(['exec','-d',name,'/bin/sh','-ec',`
    umask 077
    export IROH_SECRET="$(head -c 32 /dev/urandom | xxd -p -c 32)"
    exec /lab/dumbpipe "$@" >/lab/iroh.log 2>&1
  `,'iroh',...args]);
}

async function waitFor(check,description){
  for(let i=0;i<24;i++){
    const value=check();
    if(value)return value;
    await delay(500);
  }
  throw Error('Timed out waiting for '+description);
}

function login(cert,allowed){
  const args=['exec',client,'ssh','-F','/dev/null','-o','BatchMode=yes','-o','IdentitiesOnly=yes',
    '-o','IdentityAgent=none','-o','UserKnownHostsFile=/lab/known_hosts','-o','StrictHostKeyChecking=yes',
    '-o','ConnectTimeout=8','-i','/lab/client','-p','2200'];
  if(cert)args.push('-o',`CertificateFile=/lab/${cert}.pub`);
  args.push('tester@127.0.0.1','id -un && hostname');
  const result=spawnSync('docker',args,{encoding:'utf8',timeout:18000});
  if(!allowed){
    assert.equal(result.status,255,result.stderr);
    assert.match(result.stderr,/Permission denied \(publickey\)/);
    console.log(`${cert||'no certificate'}: OpenSSH rejected login`);
    return;
  }
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout.trim(),'tester\nnode-b');
  console.log('A -> Iroh -> B: authenticated as tester on node-b');
}

try{
  docker(['run','--rm','-v',`${process.cwd()}:/app:ro`,'-v',`${tmp}:/out`,
    '-v','ictp-go-mod:/go/pkg/mod','-v','ictp-go-build:/root/.cache/go-build',
    '-e','CGO_ENABLED=0','-w','/app/headscale-ui/sshca','golang:1.27.3-alpine',
    'go','build','-mod=readonly','-o','/out/issuer','./testdata/iroh']);
  docker(['network','create','--internal',network]);
  created=true;
  for(const name of [client,server]){
    docker(['run','-d','--name',name,'--hostname',name===client?'node-a':'node-b',
      '--network',network,'--dns','127.0.0.1','--tmpfs','/lab:exec,mode=0700',
      ...(name===client?['-v',`${tmp}:/fixture:ro`]:[]),
      '-v',`${archive}:/archive.tar.gz:ro`,'--entrypoint','/bin/sleep',image,'240']);
    started.push(name);
    run(name,'tar','xzf','/archive.tar.gz','-C','/lab');
    run(name,'ssh-keygen','-q','-t','ed25519','-N','','-f',name===client?'/lab/client':'/lab/host');
  }
  console.log(run(client,'/lab/dumbpipe','--version'),'on internal Docker network');
  run(client,'cp','/fixture/issuer','/lab/issuer');
  run(client,'chmod','700','/lab/issuer');
  console.log(run(client,'/lab/issuer'));
  write(server,'/lab/issuer.pub',run(client,'cat','/lab/issuer.pub'));
  write(client,'/lab/known_hosts','[127.0.0.1]:2200 '+run(server,'cat','/lab/host.pub'));
  run(server,'adduser','-D','-s','/bin/sh','tester');
  run(server,'/bin/sh','-ec',`printf 'tester:%s\\n' "$(head -c 32 /dev/urandom | xxd -p -c 32)" | chpasswd`);
  write(server,'/lab/sshd_config',sshdConfig);
  run(server,'/usr/sbin/sshd.pam','-t','-f','/lab/sshd_config');
  docker(['exec','-d',server,'/usr/sbin/sshd.pam','-D','-E','/lab/sshd.log','-f','/lab/sshd_config']);
  forward(server,'listen-tcp','--host','127.0.0.1:2222');
  const ticket=await waitFor(()=>run(server,'awk','$1=="dumbpipe" && $2=="connect-tcp" {print $3; exit}','/lab/iroh.log'),'Iroh ticket');
  const ip=docker(['inspect','-f','{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',server]);
  const direct=spawnSync('docker',['exec',client,'nc','-z','-w','2',ip,'2222'],{timeout:5000});
  assert.equal(direct.status,1,'sshd must not be reachable on the Docker interface');
  forward(client,'connect-tcp','--addr','127.0.0.1:2200',ticket);
  await waitFor(()=>run(client,'awk','$2=="0100007F:0898" && $4=="0A" {print "up"}','/proc/net/tcp'),'loopback TCP listener');
  login('',false);
  login('original',false);
  login('forwarded',true);
  const log=run(server,'cat','/lab/sshd.log');
  assert.match(log,/source-address|not from a permitted source|not permitted by host|not authorized from/);
  assert.match(log,/Accepted publickey for tester from 127\.0\.0\.1 .*ED25519-CERT/);
  console.log('Confirmed source-address enforcement and certificate authentication in sshd logs');
}catch(error){
  if(started.includes(server)){
    try{console.error(run(server,'tail','-n','14','/lab/sshd.log'))}catch{}
  }
  throw error;
}finally{
  for(const name of started.reverse())docker(['rm','-f','-v',name]);
  if(created)docker(['network','rm',network]);
  rmSync(tmp,{recursive:true,force:true});
}
