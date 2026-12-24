"""Exercise the Windows update worker with a disposable launcher, no user data or live network."""
import ctypes as ct
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import uuid
import zipfile

ROOT = Path(__file__).resolve().parents[1]
CSC = Path(os.environ['SystemRoot']) / 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
STUB = r'''
using System;
using System.IO;
using System.Threading;
class Fixture {
    static int Main() {
        var ready = Environment.GetEnvironmentVariable("ICTP_UPDATE_READY");
        if (ready != null) {
            var version = File.ReadAllText("app/bridge.mjs");
            if (version == "broken") return 1;
            File.WriteAllText("started", version);
            using (var ack = EventWaitHandle.OpenExisting(ready)) ack.Set();
            return 0;
        }
        using (var apply = new EventWaitHandle(false, EventResetMode.AutoReset,
                                                Environment.GetEnvironmentVariable("ICTP_UPDATE_EVENT"))) {
            Console.WriteLine("ready");
            return apply.WaitOne(20000) ? 0 : 1;
        }
    }
}
'''

def dismiss_rollback(pid):
    user32 = ct.windll.user32
    @ct.WINFUNCTYPE(ct.c_int, ct.c_void_p, ct.c_void_p)
    def visit(window, unused):
        owner = ct.c_ulong()
        handle = ct.c_void_p(window)
        user32.GetWindowThreadProcessId(handle, ct.byref(owner))
        if owner.value == pid:
            title = ct.create_unicode_buffer(128)
            user32.GetWindowTextW(handle, title, 128)
            if title.value.startswith('ICTP2P'):
                user32.PostMessageW(handle, 0x10, 0, 0)
        return 1
    user32.EnumWindows(visit, 0)


def scenario(base, version):
    root = base / version / 'ICTP2P'
    work = root / ('.ictp-update-' + uuid.uuid4().hex)
    work.mkdir(parents=True)
    shutil.copy2(base / 'stub.exe', root / 'ICTP2P.exe')
    shutil.copy2(base / 'worker.exe', work / 'apply.exe')
    (root / 'app').mkdir()
    (root / 'app/bridge.mjs').write_text('old')
    if version == 'locked':
        (root / 'app/bin').mkdir()
        (root / 'app/bin/node.exe').write_text('previous')
    (root / 'keep.txt').write_text('unchanged')
    archive = work / 'package.zip'
    with zipfile.ZipFile(archive, 'w') as z:
        z.write(base / 'stub.exe', 'ICTP2P/ICTP2P.exe')
        z.writestr('ICTP2P/app/bridge.mjs', version)
        for name in ['bin/ictp-client.exe', 'bin/node.exe', 'bin/easytier-core.exe', 'panel/index.html']:
            z.writestr('ICTP2P/app/' + name, version)
        if version == 'traversal':
            z.writestr('ICTP2P/../outside', 'invalid')
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    env = dict(os.environ, ICTP_UPDATE_EVENT='Local\\ICTP2P-lab-' + uuid.uuid4().hex)
    env.pop('ICTP_UPDATE_READY', None)
    locked = (root / 'app/bin/node.exe').open('rb') if version == 'locked' else None
    with subprocess.Popen([root / 'ICTP2P.exe'], cwd=root, env=env, stdout=subprocess.PIPE) as old:
        try:
            assert old.stdout.readline().strip() == b'ready'
            env['ICTP_PANEL_PARENT'] = str(old.pid)
            with subprocess.Popen([work / 'apply.exe', '0'*64 if version == 'corrupt' else digest],
                                  cwd=work, env=env, stdout=subprocess.PIPE) as proc:
                if version in ('traversal', 'corrupt'):
                    assert proc.wait(timeout=8) == 1 and old.poll() is None
                    assert not (root / 'outside').exists() and (root / 'app/bridge.mjs').read_text() == 'old'
                else:
                    assert proc.stdout.readline().strip() == b'ready'
                    assert old.wait(timeout=8) == 0
                    for _ in range(350):
                        if proc.poll() is not None:
                            break
                        if version in ('locked', 'broken'):
                            dismiss_rollback(proc.pid)
                        time.sleep(.1)
                    assert proc.wait(timeout=5) == 0
                    expected = 'old' if version in ('locked', 'broken') else version
                    assert (root / 'started').read_text() == expected
                    assert (root / 'app/bridge.mjs').read_text() == expected
                    assert (root / 'app/bin/node.exe').exists() == (version != 'broken')
                    if locked:
                        assert (root / 'app/bin/node.exe').read_text() == 'previous'
                    assert not (work / 'old').exists()
                assert (root / 'keep.txt').read_text() == 'unchanged'
                print('PASS', version, flush=True)
        finally:
            if locked:
                locked.close()
            if old.poll() is None:
                old.terminate()


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='ictp update ') as temp:
        base = Path(temp)
        (base / 'stub.cs').write_text(STUB)
        for src, out in [(base / 'stub.cs', 'stub.exe'), (ROOT / 'desktop/Updater.cs', 'worker.exe')]:
            subprocess.run([CSC, '/nologo', '/platform:x64', '/codepage:65001', '/reference:System.IO.Compression.dll',
                            '/out:' + str(base / out), src], check=True)
        for version in ['corrupt', 'traversal', 'new', 'broken', 'locked']:
            scenario(base, version)
