"""Sample the combined idle footprint of the Windows side of the two-device lab."""
from contextlib import ExitStack
from pathlib import Path
import argparse
import json
import os
import subprocess
import shutil
import sys
import time
from ssh import lab_hosts, stage, enable, direct, target
from pair import invite


def cleanup_desktop(root):
    # Windows may briefly keep an executable mapped after its process exits.
    deadline = time.monotonic() + 5
    while True:
        try:
            shutil.rmtree(root)
            return
        except PermissionError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.2)


def prepare_desktop(stack, args):
    # Reserve a fixed, exclusive lab path. Never reuse or remove an existing directory.
    root = (target/'test').resolve()/'desktop-windows'
    root.mkdir()
    stack.callback(cleanup_desktop, root)
    subprocess.run([sys.executable, target.parent/'bundle.py', args.manager, root,
                    '--network-engine', args.engine, '--accept-defaults'],
                   check=True, stdout=subprocess.DEVNULL)
    # Only take packaged files, never the desktop installation's config or identities.
    for plugin in ('control','cli','update','tray','capture','wallpaper','sshfs'):
        shutil.copytree(args.desktop/'plugins'/plugin, root/'plugins'/plugin)
    for group in ('plughelm','traygroups'):
        shutil.copytree(args.desktop/'collections'/group, root/'collections'/group)

    def request(op, plugin, **params):
        data = json.dumps(dict(op=op, plugin=plugin, **params))
        return json.loads(subprocess.check_output([root/'plughelm.exe', 'request', data], timeout=8))

    # No icon folding, personal drive repairs, screenshots, or wallpaper changes.
    for plugin, patch in [('tray', {'fold': False}),
                          ('sshfs', dict(drive='Z:', remote=r'\\sshfs.kr\nobody@idle.invalid', auto_repair=False)),
                          ('capture', {'interval_minutes': 1440})]:
        node = request('config', plugin)['node']
        request('stage', plugin, revision=node.get('revision', 0), patch=patch)
    for plugin in ('control', 'cli', 'update', 'tray'):
        node = request('config', plugin)['node']
        if plugin in ('control', 'cli'):
            access = {'list':['*'], 'status':['*'], 'config':['control','update']}
            if plugin == 'control':
                access['idle'] = ['control']
            node = request('access', plugin, revision=node.get('revision', 0), patch=access)
        request('enable', plugin, revision=node.get('revision', 0))
    return root


def start_desktop(host, root):
    for plugin in ('capture', 'sshfs', 'wallpaper', 'ssh'):
        node = host.ask('config', plugin=plugin)['node']
        host.ask('enable', plugin=plugin, revision=node.get('revision', 0))
        host.ask('start', plugin=plugin)
        if plugin == 'capture':
            assert host.ask('call', plugin=plugin, command='capture.pause', params={})['paused']
    assert not host.ask('call', plugin='ssh', command='ssh.status', params={})['shares']
    host.ask('call', plugin='control', command='control.open', params={})
    tree = json.loads(subprocess.check_output([root/'plugins/cli/ph.exe', 'tree', '--json'], timeout=8))
    groups = {g['id']:g for g in tree['tree']['groups']}
    assert groups['p2p']['plugins'] == ['network', 'ssh']
    assert not {'network','ssh'}.intersection(
        p for g in groups['traygroups']['groups'] for p in g['plugins'])
    pids = []
    for plugin in ('control', 'tray', 'capture', 'sshfs', 'wallpaper', 'update'):
        row = host.ask('status', plugin=plugin)
        assert row['state'] == 'ready', (plugin, row['state'])
        pids.append(row['pid'])
    print('Ready: desktop plugins; CLI is a one-shot command')
    return pids


def measure(a, additional, desktop_pids):
    net = a.ask('status')['pid']
    terminal = a.ask('status', plugin='ssh')['pid']
    roots = [a.proc.pid, *additional]
    if any(pid <= 0 for pid in roots):
        raise ValueError('Expected positive manager PIDs')
    root_ids = ','.join(map(str, roots))
    required = ','.join(map(str, [net, terminal, *desktop_pids]))
    filename = 'idle-combined.json' if additional else 'idle-memory.json'
    dest = target / 'test' / ('idle-desktop.json' if desktop_pids else filename)
    env = dict(os.environ, TG_REPORT=str(dest))
    script = Path(__file__).with_name('idle-memory.ps1').read_text(encoding='utf8')
    command = (
        "$engine=@(Get-CimInstance Win32_Process -Filter "
        f"\"ParentProcessId={net} AND Name='easytier-core.exe'\" | ForEach-Object ProcessId)\n"
        "if ($engine.Count -ne 1) {throw 'Expected one network engine'}\n"
        "& {\n" + script + "\n} "
        f'-ManagerId @({root_ids}) -RequiredIds "{required},$($engine[0])" '
        '-OutputPath $env:TG_REPORT'
    )
    subprocess.run(['powershell', '-NoProfile', '-NonInteractive', '-Command', command],
                   check=True, env=env, timeout=110)
    report = json.loads(dest.read_text(encoding='utf-8-sig'))
    assert report['peak_bytes'] <= report['limit_bytes']
    print('Peak sample:', [(p['Name'], p['WorkingSetPrivate'])
                          for p in max(report['samples'],key=lambda r:r['bytes'])['processes']])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ('manager', 'engine', 'linux', 'registry'):
        parser.add_argument(option, type=Path)
    parser.add_argument('--include-manager', action='append', type=int, default=[],
                        help='Also count this existing Windows manager PID and its descendants')
    parser.add_argument('--desktop', type=Path, metavar='BUNDLE',
                        help='Include all nine Windows packages and open the control window')
    args = parser.parse_args()
    if args.desktop and args.include_manager:
        parser.error('Desktop measurement must use a single isolated manager')
    with ExitStack() as stack:
        root = prepare_desktop(stack, args) if args.desktop else None
        a, b, name = lab_hosts(stack, args, stage, desktop=root)
        net = a.change('create', label='Idle')['network']
        invite(a, b, net, True)
        direct(a, b, net)
        enable(b)
        if args.desktop:
            pids = start_desktop(a, root)
        else:
            enable(a)
            pids = []
        measure(a, args.include_manager, pids)
        direct(a, b, net)
