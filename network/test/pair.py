"""Real Windows + Linux Docker test. Registry and both data roots are disposable."""
import argparse
from contextlib import ExitStack
from pathlib import Path
import secrets
import socket
import subprocess as sp
import time
from check import Session, wait, bundle, target

# Keep the Windows path stable across runs. Only use this folder for this lab.
def package(manager, engine):
    root = target.parent / 'artifacts/web-test/ICTP2P'
    marker = root/'.p2p-test-root'
    if not root.exists():
        bundle(manager, root, engine, target/'release')
        marker.touch()
    else:
        import shutil
        if not marker.is_file():
            raise RuntimeError('Refusing to overwrite an existing non-lab ICTP2P installation')
        config = root/'config.yml'
        if config.exists() and 'http://127.0.0.1:' not in config.read_text(encoding='utf8'):
            raise RuntimeError('Refusing non-lab data')
        for src, dst in [(manager,root/'plughelm.exe'),
                         (target/'release/network.exe',root/'plugins/network/network.exe'),
                         (target.parent/'network/plugin.yml',root/'plugins/network/plugin.yml')]:
            shutil.copy2(src, dst)
        config.unlink(missing_ok=True)
    return root


def port():
    with socket.socket() as s:
        s.bind(('127.0.0.1',0))
        return s.getsockname()[1]


def lab_hosts(stack, args, extra=None, *, desktop=None):
    root = desktop or package(args.manager, args.engine)
    if extra:
        extra(root,args.linux)
    name = 'tg-network-' + secrets.token_hex(5)
    api, seed = port(), port()
    cmd = f"""cp -R /base /tmp/run
chown -R ubuntu:ubuntu /tmp/run
chmod +x /tmp/run/plughelm /tmp/run/plugins/network/network /tmp/run/plugins/network/bin/easytier-*
if [ -f /tmp/run/plugins/ssh/ssh ]; then chmod +x /tmp/run/plugins/ssh/ssh; fi
head -c 32 /dev/urandom | base64 >admin-password
/tmp/run/plugins/network/bin/easytier-core --no-tun --disable-ipv6 --disable-upnp --stun-servers --rpc-portal 127.0.0.1:15888 --network-name local-seed --listeners udp://0.0.0.0:{seed} --relay-network-whitelist --relay-all-peer-rpc --disable-relay-data >/dev/null 2>&1 &
exec /registry"""
    sp.run(['docker','run','-d','--rm','--name',name,
            '-v',f'{args.linux.resolve()}:/base:ro','-v',f'{args.registry.resolve()}:/registry:ro',
            '-p',f'127.0.0.1:{api}:{api}', '-p',f'127.0.0.1:{seed}:{seed}/udp',
            '-e',f'ICTP_REGISTRY_LISTEN=0.0.0.0:{api}', '-w','/tmp',
            'ubuntu:24.04','bash','-ec',cmd], check=True,stdout=sp.DEVNULL)
    stack.callback(sp.run,['docker','rm','-f',name],stdout=sp.DEVNULL)
    wait(lambda:sp.run(['docker','exec',name,'test','-s','/tmp/admin-password'],capture_output=True).returncode==0)
    a = Session([root/'plughelm.exe','serve'] + (['--local'] if desktop else []))
    stack.callback(a.close)
    b = Session(['docker','exec','-i','-u','ubuntu','-e','HOME=/home/ubuntu',name,'/tmp/run/plughelm','serve'])
    stack.callback(b.close)
    for s, label in [(a,'Windows'),(b,'Linux')]:
        s.start(label,api,seed)
        s.change('sync')
        assert s.call('status')['last_sync']
    return a,b,name


def invite(a,b,net,approve):
    ticket=a.change('invite',network=net)
    assert 0 < ticket['expires'] - time.time() <= 305
    b.change('join',link=ticket['link'])
    b.change('join',expected='invalid_invitation',link=ticket['link'])
    a.change('sync')
    request=a.call('requests')['incoming'][0]
    assert request['target']==b.call('status')['device']
    assert 'cert' not in request and 'secret' not in request
    a.change('approve' if approve else 'reject', network=net, request=request['request'], target=request['target'])
    b.change('sync')
    assert not b.call('requests')['applying']
    assert len(b.call('list'))==int(approve)


def direct(a,b,net):
    def check():
        links=[]
        for s in (a,b):
            rows=s.call('devices',network=net)
            assert len(rows)==2 and {d['name'] for d in rows}=={'Windows','Linux'}
            remote=next(d for d in rows if not d['local'])
            if not remote['direct']:
                return None
            assert remote['link']['transport']=='udp'
            links.append(remote['link']['latency_ms'])
        return links
    try:
        print('PASS direct UDP latency (ms)',wait(check,50),flush=True)
    except AssertionError:
        for s in (a,b):
            print([(n['engine'],n['seed'],n['direct']) for n in s.call('list')])
        raise


def stream(a,b,net,name):
    from hashlib import sha256
    def request():
        return a.call('connect',network=net,device=b.call('status')['device'],service='echo')
    def read(sock,size):
        data=b''
        while len(data)<size:
            chunk=sock.recv(size-len(data))
            if not chunk: raise EOFError()
            data+=chunk
        return data
    def claim(r):
        sock=socket.create_connection(('127.0.0.1',r['port']),10)
        sock.sendall(r['ticket'].encode())
        assert read(sock,43)==r['proof'].encode()
        return sock
    denied_request=request()
    with claim(denied_request) as denied:
        assert not denied.recv(1), 'unshared service accepted'
    device=b.call('status')['device']
    def renew(session,side='connect',service='echo',error=None):
        return a.ask('call',command='network.'+side,version=2,error=error,params=dict(
            network=net,device=device,service=service,check=True,stream=session['stream']))
    renew(denied_request,error='plugin:stale_stream')
    with socket.socket() as retry:
        retry.settimeout(2)
        assert retry.connect_ex(('127.0.0.1',denied_request['port']))!=0
    def accept():
        return a.call('accept',network=net,device=device,service='echo')
    unused=a.call('accept',network=net,device=device,service='unused')
    pending=accept()
    with claim(pending) as idle:
        idle.settimeout(16)
        start=time.monotonic()
        assert renew(pending,side='accept')['binding']==pending['binding']
        assert idle.recv(1)==b'', 'expired lease stayed open'
        assert 11.5 <= time.monotonic()-start < 16
    for old,service in [(unused,'unused'),(pending,'echo')]:
        renew(old,side='accept',service=service,error='plugin:stale_stream')
    with socket.socket() as late:
        late.settimeout(2)
        assert late.connect_ex(('127.0.0.1',unused['port']))!=0
    replacement=accept()
    with claim(replacement) as fresh:
        fresh.settimeout(0.5)
        try:
            fresh.recv(1)
        except socket.timeout:
            assert renew(replacement,side='accept')['binding']==replacement['binding']
        else:
            raise AssertionError('expired lease did not release the service slot')
    print('PASS unclaimed ticket invalidated, 12s lease expired, service reusable')
    r=b.call('accept',network=net,device=a.call('status')['device'],service='echo')
    script="""read -r ticket proof
exec 3<>/dev/tcp/127.0.0.1/%d
printf %%s "$ticket" >&3
read -r -N43 answer <&3
test "$answer" = "$proof"
echo ready
read -r -t 14 -N1 connected <&3
head -c 65536 <&3 | sha256sum >&3
cat <&3 >/dev/null
""" % r['port']
    with sp.Popen(['docker','exec','-i',name,'bash','-ec',script],stdin=sp.PIPE,stdout=sp.PIPE) as server:
        server.stdin.write((r['ticket']+' '+r['proof']+chr(10)).encode())
        server.stdin.flush()
        assert server.stdout.readline().strip()==b'ready'
        outbound=request()
        with claim(outbound) as s:
            assert s.recv(1)==bytes([1]),'stream handshake'
            assert renew(outbound)['binding']==outbound['binding']
            renew(outbound,side='accept',error='plugin:stale_stream')
            renew(outbound,service='other',error='plugin:stale_stream')
            data=secrets.token_bytes(65536)
            s.sendall(data)
            assert read(s,64)==sha256(data).hexdigest().encode()
            assert read(s,4).strip()==b'-'
            b.change('disconnect',network=net)
            assert not s.recv(1)
        assert server.wait(5)==0
    print('PASS authenticated 64 KiB, denied by default, teardown')


def test(stack,args):
    a,b,name=lab_hosts(stack,args)
    net=a.change('create',label='跨平台测试')['network']
    invite(a,b,net,False)
    invite(a,b,net,True)
    print('PASS single use, reject, approve, member identities',flush=True)
    direct(a,b,net)
    second=a.change('create',label='第二个网络')['network']
    assert len(a.call('devices',network=second))==1
    assert len(b.call('list'))==1
    stream(a,b,net,name)
    assert b.call('list')[0]['engine']=='paused'
    assert not any(d['direct'] for d in b.call('devices',network=net))
    b.ask('restart')
    b.change('sync')
    assert b.call('list')[0]['engine']=='paused'
    b.change('resume',network=net)
    direct(a,b,net)
    a.change('disconnect',network=second)
    direct(a,b,net)
    print('PASS multiple networks, isolated pause, persisted state, reconnect',flush=True)
    pid=b.ask('status')['pid']
    sp.run(['docker','exec',name,'kill','-KILL',str(pid)],check=True)
    wait(lambda:b.ask('status')['state']=='stopped')
    # Ignore the seed. There must be no running EasyTier process from this plugin.
    def clean():
        check = 'for f in /proc/[0-9]*/cmdline; do if grep -aq "^bin/easytier-core" "$f"; then exit 1; fi; done'
        return sp.run(['docker','exec',name,'bash','-c',check],capture_output=True).returncode==0
    assert wait(clean)
    print("PASS plugin crash cleanup",flush=True)


if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    for option in ['manager','engine','linux','registry']:
        p.add_argument(option,type=Path)
    with ExitStack() as stack:
        test(stack,p.parse_args())
