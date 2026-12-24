"""Install a rootless, data-relay-disabled discovery node using an SSH alias."""
import hashlib
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here.parents[1] / 'desktop'))
from easytier_dist import install

host = sys.argv[1]
if not host or host.startswith('-'):
    raise ValueError('Specify an SSH host alias')
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    install('linux-x86_64', root)
    files = {'image/easytier-core': root / 'easytier-core',
             'image/Containerfile': here / 'Containerfile',
             'seed.nginx': here / 'seed.nginx',
             'enable-https.sh': here / 'enable-https.sh',
             'ictp-seed.service': here / 'ictp-seed.service',
             'install.sh': here / 'install.sh'}
    checksum = root / 'SHA256SUMS'
    checksum.write_bytes(''.join(f'{hashlib.sha256(p.read_bytes()).hexdigest()}  {name}\n'
                                 for name, p in files.items()).encode())
    with tarfile.open(root / 'upload.tar.gz', 'w:gz') as archive:
        for name, file in files.items():
            archive.add(file, name)
        archive.add(checksum, 'SHA256SUMS')
    with open(root / 'upload.tar.gz', 'rb') as upload:
        subprocess.run(['ssh', '-o', 'BatchMode=yes', host,
                        'umask 077 && mkdir -p ~/.local/share/ictp-seed && cd ~/.local/share/ictp-seed'
                        ' && tar -xzf - && sh install.sh'], stdin=upload, check=True, timeout=120)
