"""Build a clean PlugHelm data root from ICTP2P release artifacts."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess

REPO = Path(__file__).resolve().parent
WINDOWS = os.name == 'nt'
SUFFIX = '.exe' if WINDOWS else ''
BINDINGS = {'network.list': 1, 'network.devices': 1, 'network.connect': 2, 'network.accept': 2}


def package(args):
    root = args.output.resolve()
    if root.exists() and any(root.iterdir()):
        raise ValueError('Use a new empty output directory')
    files = {Path('plughelm' + SUFFIX): args.manager}
    for name in dict.fromkeys(args.plugins):
        plugin = Path('plugins') / name
        manifest = 'plugin.yml' if WINDOWS else 'plugin.linux.yml'
        files[plugin/'plugin.yml'] = REPO/name/manifest
        files[plugin/'ui.yml'] = REPO/name/'ui.yml'
        files[plugin/(name+SUFFIX)] = args.release/(name+SUFFIX)
    if 'network' in args.plugins:
        if not args.network_engine:
            raise ValueError('network requires --network-engine (see network/README.md)')
        binaries = ['easytier-core'+SUFFIX, 'easytier-cli'+SUFFIX]
        if WINDOWS:
            binaries.append('Packet.dll')
        for item in binaries:
            files[Path('plugins/network/bin')/item] = args.network_engine/item
    for source in files.values():
        if not source.is_file():
            raise FileNotFoundError(source)
    for rel, source in files.items():
        (root/rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, root/rel)
    shutil.copytree(REPO/'collections/p2p', root/'collections/p2p')
    manager = root/('plughelm'+SUFFIX)
    catalog = json.loads(subprocess.check_output([manager, 'list']))
    if {r['id'] for r in catalog if 'installed' in r} != set(args.plugins):
        raise RuntimeError('PlugHelm could not load all requested plugin manifests')
    if {'network', 'ssh'}.issubset(args.plugins):
        print('Optional SSH bindings to network:', BINDINGS)
        if args.accept_defaults:
            revision = 0
            for command, version in BINDINGS.items():
                grant = dict(op='grant', plugin='ssh', provider='network',
                             command=command, version=version, revision=revision)
                node = json.loads(subprocess.check_output([manager, 'request', json.dumps(grant)]))
                revision = node['revision']
    print('Prepared', root, 'with all plugins disabled. No SSH sharing.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manager', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--plugins', nargs='+', choices=['network','ssh'], default=['network','ssh'])
    parser.add_argument('--release', type=Path, default=REPO/'target/release')
    parser.add_argument('--network-engine', type=Path)
    parser.add_argument('--accept-defaults', action='store_true', help='Bind SSH to the bundled network provider')
    package(parser.parse_args())
