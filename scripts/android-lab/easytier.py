"""Exercise real user-space EasyTier inside the project's Android x86_64 emulator."""
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / "desktop"))
from easytier_dist import install


def call(*args, **kwargs):
    return subprocess.check_output(args, timeout=60, **kwargs).strip()


container = call('docker', 'compose', '-f', 'compose.android-lab.yaml', 'ps', '-q', 'android').decode()
adb = ['docker', 'exec', container, 'adb', '-s', 'emulator-5554']
if call(*adb, 'shell', 'getprop', 'ro.product.cpu.abi') != b'x86_64':
    raise RuntimeError('This test requires the Android x86_64 lab')
run_id = 'ictp-et-' + uuid.uuid4().hex[:10]
guest = '/data/local/tmp/' + run_id
shared = '/tmp/' + run_id
common = ['--no-tun', '--use-smoltcp', '--bind-device', 'false', '--disable-upnp',
          '--disable-ipv6', '--stun-servers', '--network-name', run_id,
          '--enable-quic-proxy', '--p2p-only', '--disable-relay-data',
          '--relay-network-whitelist', '--udp-whitelist', '0']
with tempfile.TemporaryDirectory(dir=root / 'artifacts') as tmp:
    stage = Path(tmp)
    install('linux-x86_64', stage)
    (stage / 'origin.mjs').write_bytes((root / 'scripts/container-lab-origin.js').read_bytes())
    (stage / 'secret').write_text(uuid.uuid4().hex)
    call('docker', 'cp', str(stage), container + ':' + shared)
    try:
        call(*adb, 'push', shared, guest)
        call(*adb, 'shell', 'chmod', '700', guest + '/easytier-core', guest + '/easytier-cli')
        call('docker', 'run', '-d', '--rm', '--name', run_id, '--cap-drop=ALL',
             '--network', 'container:' + container, '-v', f'{stage}:/et:ro', 'ictp2p-node:mesh',
             'sh', '-ec', 'node /et/origin.mjs & export ET_NETWORK_SECRET="$(cat /et/secret)"\n'
             'exec /et/easytier-core "$@"', 'core', *common, '--ipv4', '10.203.0.1',
             '--tcp-whitelist', '8790', '--rpc-portal', '127.0.0.1:32110',
             '--listeners', 'udp://127.0.0.1:32111')
        flags = common + ['--ipv4', '10.203.0.2', '--tcp-whitelist', '0',
                          '--rpc-portal', '0.0.0.0:32112', '--rpc-portal-whitelist', '127.0.0.1/32',
                          '--listeners', 'udp://0.0.0.0:32113',
                          '--peers', 'udp://10.0.2.2:32111', '--port-forward',
                          'tcp://0.0.0.0:32114/10.203.0.1:8790']
        command = f'cd {guest} && export ET_NETWORK_SECRET="$(cat secret)" && echo $$ >pid && exec ./easytier-core ' + ' '.join(flags) + ' >run.log 2>&1'
        child = subprocess.Popen([*adb, 'shell', command], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(45):
                rows = call('docker', 'exec', run_id, '/et/easytier-cli', '-p', '127.0.0.1:32110', 'peer')
                if any(b'10.203.0.2' in row and b'p2p' in row for row in rows.splitlines()):
                    break
                if child.poll() is not None:
                    log=call(*adb,'shell',f'cd {guest} && tail -n 8 run.log')
                    print(log.replace((stage/'secret').read_bytes(),b'[redacted]'))
                    raise RuntimeError('Android core exited')
                time.sleep(1)
            else:
                raise RuntimeError('No Android direct peer')
            print('Android to Linux UDP direct', flush=True)
            time.sleep(2)
            data = call(*adb, 'exec-out', "printf 'GET /sample.bin HTTP/1.0\\r\\nHost: test\\r\\n"
                        "Range: bytes=0-65535\\r\\n\\r\\n' | toybox nc -w 15 -W 20 127.0.0.1 32114")
            head, _, body = data.partition(b'\r\n\r\n')
            if b'206' not in head or body != bytes(i % 251 for i in range(65536)):
                print(head[:128], call(*adb,'shell',f'cd {guest} && tail -n 6 run.log').replace((stage/'secret').read_bytes(),b'[redacted]'))
                raise RuntimeError(f'Android HTTP range mismatch ({len(body)} bytes)')
            rows = call(*adb, 'shell', guest + '/easytier-cli', '-p', '127.0.0.1:32112', 'proxy')
            if b'Quic' not in rows:
                print(rows[:500])
                raise RuntimeError('QUIC transfer not observed')
            print('PASS: Android 11 x86_64, real core, P2P + QUIC, verified 64 KiB HTTP Range')
        finally:
            if child.poll() is None:
                call(*adb, 'shell', f'cd {guest} && test -f pid && kill "$(cat pid)"')
                child.wait(timeout=15)
    finally:
        subprocess.run(['docker', 'rm', '-f', run_id], capture_output=True)
        call(*adb, 'shell', 'rm', '-rf', guest)
        call('docker', 'exec', '-u', '0', container, 'rm', '-rf', shared)
