"""Standalone SSH package: no network provider, no system SSH setup."""
import argparse
import json
from pathlib import Path
import os
import subprocess as sp
import sys
import time
import shutil
import tempfile
from urllib.error import HTTPError
from urllib.request import Request, build_opener, ProxyHandler

repo = Path(__file__).resolve().parents[2]


def install(root, name):
    folder = root / 'plugins' / name
    folder.mkdir()
    src = Path(__file__).with_name('provider.py')
    exe = folder / ('peer.exe' if os.name=='nt' else 'peer')
    if os.name=='nt':
        shutil.copy2(sys.executable,exe)
        shutil.copy2(src,folder)
    else:
        exe.write_bytes(f'#!{sys.executable}\n'.encode()+src.read_bytes())
        exe.chmod(0o755)
    manifest=dict(id=name,name=name,version='1.0.0',protocol=2,platforms=['windows','linux'],
                  entry=exe.name,args=['provider.py'] if os.name=='nt' else [],mode='resident',
                  commands={'network.list':1,'network.devices':1,'network.accept':2})
    (folder/'plugin.yml').write_text(json.dumps(manifest),encoding='utf8')


def providers(root,ask,http):
    instance = ask('status')['instance']
    def bind(provider,method='list',version=1):
        ask('grant',command='network.'+method,version=version,provider=provider,
            revision=ask('status')['revision'])
    for name in ['first','second']:
        install(root,name)
    ask('refresh')
    bind('first')
    assert http(503)['error']=='provider_disabled'
    ask('enable',plugin='first',revision=0)
    assert http(503)['error']=='provider_not_ready'
    assert ask('status',plugin='first')['state']=='stopped'
    ask('start',plugin='first')
    assert http(200)[0]['label']=='first'
    ask('enable',plugin='second',revision=0)
    ask('start',plugin='second')
    ask('stop',plugin='first')
    assert http(503)['error']=='provider_not_ready'
    bind('second')
    assert http(200)[0]['label']=='second'
    assert ask('status')['instance']==instance
    print('PASS provider selection without restart, unsolicited fallback or implicit wake')
    ask('start',plugin='first')
    status=lambda:ask('call',command='ssh.status',params={})
    if status()['can_share']:
        bind('second','devices')
        bind('second','accept',2)
        target=dict(network='N'*43,device='D'*43)
        ask('call',command='ssh.allow',params=target)
        def until(test):
            deadline=time.monotonic()+9
            while time.monotonic()<deadline:
                if test(status()):return
                time.sleep(.1)
            raise AssertionError('unexpected share state')
        until(lambda s:any(r['ready'] for r in s['shares']))
        time.sleep(2.3)
        assert status()['shares']
        bind('first','accept',2)
        until(lambda s:not s['shares'] and s['last_error']=='stream_changed')
        assert ask('status')['instance']==instance
        print('PASS replacement cannot inherit a pending SSH authorization')
    else:
        print('SKIP incoming share requires ordinary user')
    for name in ['first','second']:
        ask('stop',plugin=name)


def check(manager, release):
    lab=repo/'target/test'
    lab.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=lab) as root:
        sp.run([sys.executable,repo/'bundle.py',manager,root,'--plugins','ssh',
                '--release',release],check=True,stdout=sp.DEVNULL)
        exe=Path(root)/('plughelm.exe' if os.name=='nt' else 'plughelm')
        env=os.environ.copy()
        if os.name=='nt':
            env['PYTHONHOME']=sys.base_prefix
            env['PATH']=sys.base_prefix+os.pathsep+env['PATH']
        with sp.Popen([exe,'serve'],stdin=sp.PIPE,stdout=sp.PIPE,env=env) as proc:
            seq=0
            def ask(op,plugin="ssh",**kwargs):
                nonlocal seq
                seq+=1
                raw=json.dumps(dict(id=seq,op=op,plugin=plugin,**kwargs))
                proc.stdin.write(raw.encode()+b'\n')
                proc.stdin.flush()
                reply=json.loads(proc.stdout.readline())
                assert 'error' not in reply,reply.get('error')
                return reply['result']
            assert not ask('status')['enabled']
            ask('enable',revision=0)
            ask('start')
            addr,ticket=ask('call',command='ssh.url')['url'].split('/#')
            opener=build_opener(ProxyHandler({}))

            def post(path,status,source=addr,token=''):
                headers={'Content-Type':'application/json','Origin':source,'Authorization':'Bearer '+token}
                req=Request(addr+'/api/'+path,json.dumps(dict(ticket=ticket)).encode(),headers)
                try:
                    with opener.open(req,timeout=7) as res:
                        assert res.status==status
                        return json.load(res)
                except HTTPError as err:
                    assert err.code==status,(path,err.code)
                    if status==503:return json.load(err)
            post('login',403,'http://example.invalid')
            post('networks',403)
            session=post('login',200)['token']
            post('login',403)
            assert post('networks',503,token=session)['error']=='provider_denied'
            assert post('status',200,token=session)['shares']==[]
            providers(Path(root),ask,lambda code:post('networks',code,token=session))
            ask('stop')
            ask('exit')
            assert proc.wait(5)==0
            print('PASS standalone, origin, one-use login, no network fallback, no sharing')


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manager',type=Path)
    parser.add_argument('--release',type=Path,default=repo/'target/release')
    args=parser.parse_args()
    check(args.manager.resolve(),args.release.resolve())