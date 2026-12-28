"""Interactive preview of a dedicated bundle. Never reapply a disabled choice."""
import itertools
import json
import os
from pathlib import Path
import subprocess
import sys


def choose(exe):
    def query(op, **kwargs):
        payload = json.dumps(dict(op=op, **kwargs))
        return json.loads(subprocess.check_output([exe, 'request', payload]))

    catalog = {row['id']: row for row in query('list')}
    proposed = {}
    selected = []
    for plugin in ('network', 'ssh'):
        row = catalog.get(plugin, {})
        if 'installed' not in row:
            print(plugin, row.get('unavailable', 'not installed'))
            continue
        node = query('config', plugin=plugin)['node']
        if node.get('enabled') is True:
            selected.append(plugin)
        elif 'enabled' not in node:
            proposed[plugin] = node.get('revision', 0)
        else:
            print(plugin, 'disabled; skipping')
    if proposed:
        print('First use: enable and start', ', '.join(proposed),
              'and open local pages. No remote shell sharing.')
        if input('Enable these plugins? [y/N] ').strip().lower() == 'y':
            for plugin, revision in proposed.items():
                query('enable', plugin=plugin, revision=revision)
                selected.append(plugin)
    return selected


def preview(root, *, open_pages=True):
    exe = root / ('plughelm.exe' if os.name == 'nt' else 'plughelm')
    selected = choose(exe)
    if not selected:
        return
    sequence = itertools.count(1)
    with subprocess.Popen([exe, 'serve'], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        def request(plugin, op, **args):
            msg = dict(id=next(sequence), plugin=plugin, op=op, **args)
            proc.stdin.write(json.dumps(msg).encode() + b'\n')
            proc.stdin.flush()
            line = proc.stdout.readline()
            if not line:
                raise RuntimeError('Preview directory unavailable or already running')
            reply = json.loads(line)
            if reply.get('id') != msg['id'] or 'error' in reply:
                raise RuntimeError((plugin, op, reply.get('error', 'wrong_id')))
            return reply['result']

        try:
            while True:
                for plugin in selected:
                    try:
                        # serve starts enabled residents. Never start a missing or stopped peer.
                        command = plugin + ('.open' if open_pages else '.url')
                        request(plugin, 'call', command=command, params={})
                        print(plugin, 'ready')
                    except RuntimeError as error:
                        print(error, file=sys.stderr)
                if not open_pages or input('Enter: reopen pages | q: stop preview > ').strip().lower() == 'q':
                    break
        finally:
            if proc.poll() is None:
                request('', 'exit')


if __name__ == '__main__':
    preview(Path(sys.argv[1]).resolve())
