"""Two managers, no system sshd, Windows Chrome -> Docker PTY over network."""
import argparse
from contextlib import ExitStack
from pathlib import Path
import queue
import shutil
import subprocess as sp
import sys
import threading

repo = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(repo/'network/test'))
from check import wait, target
from pair import lab_hosts, direct


def stage(windows, linux):
    for root, suffix, manifest, exe in [
        (windows,'.exe','plugin.yml',target/'release/ssh.exe'),
        (linux,'','plugin.linux.yml',target/'test/ssh-linux'),
    ]:
        folder=root/'plugins/ssh'
        folder.mkdir(exist_ok=True)
        shutil.copy2(repo/'ssh'/manifest,folder/'plugin.yml')
        shutil.copy2(repo/'ssh/ui.yml',folder)
        shutil.copy2(exe,folder/('ssh'+suffix))
        shutil.copytree(repo/'collections/p2p',root/'collections/p2p',dirs_exist_ok=True)


def ssh(s, op, **kwargs):
    return s.ask('call',plugin='ssh',command='ssh.'+op,params=kwargs)


def enable(s):
    assert s.ask('status',plugin='ssh')['enabled'] is False
    for i,cap in enumerate(('list','devices','connect','accept')):
        s.ask('grant',plugin='ssh',provider='network',command='network.'+cap,
              version=2 if cap in ('connect','accept') else 1,revision=i)
    s.ask('enable',plugin='ssh',revision=4)
    s.ask('start',plugin='ssh')
    assert ssh(s,'status')['shares']==[]


def run(args,stack):
    a,b,name=lab_hosts(stack,args,stage)
    docker=['docker','exec',name]
    check='! command -v sshd && ! command -v ssh && ! grep -qi ":0016 .* 0A " /proc/net/tcp*'
    sp.run([*docker,'bash','-ec',check],check=True)
    browser=sp.Popen(['node',repo/'integration/ssh.cjs'],cwd=repo,
                     stdin=sp.PIPE,stdout=sp.PIPE)
    stack.callback(browser.kill)
    q=queue.Queue()

    def reader():
        for line in browser.stdout:
            q.put(line.strip().decode())
        q.put('closed')

    threading.Thread(target=reader,daemon=True).start()

    def step(text,expected):
        browser.stdin.write((text+'\n').encode())
        browser.stdin.flush()
        result=q.get(timeout=35)
        assert result==expected,(result,expected)
        print('PASS',result,flush=True)

    browser.stdin.write((a.call('url')['url']+'\n').encode())
    browser.stdin.flush()
    link=q.get(timeout=25)
    assert link.startswith('http://127.0.0.1:') and '/ictp/join#' in link
    b.change('join',link=link)
    a.change('sync')
    step('approve','browser create, single-use invite and approval')
    b.change('sync')
    net=a.call('list')[0]['id']
    direct(a,b,net)
    for s in (a,b):
        enable(s)
    who=dict(network=net,device=a.call('status')['device'])
    step(ssh(a,'url')['url'],'local login, replay denied, device list, unshared connection denied')

    def allow():
        assert ssh(b,'allow',**who)['pending']
        wait(lambda:any(row['ready'] for row in ssh(b,'status')['shares']),6)

    allow()
    step('connect','SSH PTY, non-root identity, resize, interactive output')
    ssh(b,'revoke',**who)
    step('revoked','revoke disconnects active terminal')
    assert not ssh(b,'status')['shares']
    wait(lambda:sp.run([*docker,'pgrep','-u','ubuntu','-x','bash'],capture_output=True).returncode==1)
    allow()
    step('reconnect','new authorized connection')
    rev=b.ask('config',plugin='ssh')['node']['revision']
    b.ask('revoke',plugin='ssh',revision=rev,command='network.accept')
    step('withdraw','manager revoke disconnects active terminal')
    wait(lambda:not ssh(b,'status')['shares'])
    b.ask('grant',plugin='ssh',revision=rev+1,version=2,command='network.accept',provider='network')
    allow()
    step('reconnect','new authorized connection')
    b.ask('stop')
    step('offline','network stop disconnects active terminal')
    assert browser.wait(10)==0
    wait(lambda:not ssh(b,'status')['shares'])
    for s in (a,b):
        s.ask('stop',plugin='ssh')
    sp.run([*docker,'bash','-ec',check],check=True)
    print('PASS no system SSH binaries or listener, both plugins stopped')


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    for option in ('manager','engine','linux','registry'):
        parser.add_argument(option,type=Path)
    with ExitStack() as stack:
        run(parser.parse_args(),stack)