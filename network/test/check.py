"""Test the packaged plugin using the public PlugHelm v2 interface."""
import argparse
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess as sp
import sys
import tempfile
import threading
import time

repo = Path(__file__).resolve().parents[2]
target = repo / "target"
lab = target / "test"
lab.mkdir(exist_ok=True, parents=True)


def wait(fn, timeout=25):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        val = fn()
        if val:
            return val
        time.sleep(.25)
    raise AssertionError(f"timed out after {timeout}s")


class Session:
    def __init__(self, args):
        self.proc = sp.Popen(args, stdin=sp.PIPE, stdout=sp.PIPE)
        self.q = queue.Queue()
        self.seq = 0
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.proc.stdout:
            self.q.put(json.loads(line))
        self.q.put(None)

    def ask(self, op, error=None, plugin='network', **kw):
        self.seq += 1
        msg = dict(op=op, id=self.seq, plugin=plugin, **kw)
        self.proc.stdin.write(json.dumps(msg).encode()+b'\n')
        self.proc.stdin.flush()
        result = self.q.get(timeout=9)
        assert result and result["id"] == self.seq and result.get("error") == error, (
            op, kw.get('command'), result and result.get('error'))
        return result.get('result')

    def close(self):
        if self.proc.poll() is None:
            try:
                self.ask("exit")
            finally:
                self.proc.stdin.close()
                assert self.proc.wait(10) == 0

    def call(self, name, **params):
        version = 2 if name in ('connect','accept') else 1
        return self.ask('call', command='network.'+name, version=version, params=params)

    def change(self, name, expected=None, **kwargs):
        key = self.call(name, **kwargs)["task"]

        def done():
            reply = self.call("status", task=key)
            if reply["done"]:
                return reply
        reply = wait(done)
        assert reply.get("error") == expected, (name, reply.get("error"))
        return reply.get('result')

    def start(self, name, port, seed):
        assert not self.ask("status")["enabled"]
        self.ask('start', error='disabled')
        self.ask("stage", revision=0, patch=dict(
            device_name=name, registry=f'http://127.0.0.1:{port}/ictp',
            seed=f'udp://127.0.0.1:{seed}', stun=False))
        self.ask('enable', revision=1)
        self.ask('start')
        assert self.ask('status')['state'] == 'ready'
        self.ask("commit", revision=3, patch={'registry': 'http://untrusted.example/ictp'},
                 error="plugin:registry")
        self.change("join", expected="invalid_invitation", link="https://wrong.test/ictp/join#abc.def")


def bundle(manager, root, engine, release):
    args = [sys.executable, repo / "bundle.py", manager, root, "--plugins", "network"]
    sp.run([*args, "--release", release, "--network-engine", engine],
           check=True, stdout=sp.DEVNULL)


def smoke(manager, engine, release):
    with tempfile.TemporaryDirectory(dir=lab) as tmp:
        root = Path(tmp)
        bundle(manager, root, engine, release)
        assert {item.name for item in (root/'plugins').iterdir()} == {'network'}
        assert {item.name for item in (root/'collections').iterdir()} == {'p2p'}
        s = Session([root / ('plughelm.exe' if os.name == 'nt' else 'plughelm'), 'serve'])
        try:
            s.start("local", 1, 11010)
            first = s.call('status')
            assert first['networks'] == []
            assert 'PRIVATE' not in (root/'config.yml').read_text(encoding='utf8')
            s.ask('stop')
            assert s.ask('status')['state']=='stopped'
            s.ask('start')
            assert s.call('status')['device']==first['device']
            s.ask('disable', revision=s.ask('status')['revision'])
            assert s.ask('status')['enabled'] is False
            print('PASS: standalone P2P group, default off, validation, identity persists, stop and disable')
        finally:
            s.close()


if __name__ == "__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manager", type=Path)
    parser.add_argument("engine", type=Path)
    parser.add_argument("--release",type=Path,default=target/'release')
    args=parser.parse_args()
    smoke(args.manager.resolve(),args.engine.resolve(),args.release.resolve())
