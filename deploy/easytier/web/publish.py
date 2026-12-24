"""Deploy the official embedded console with the same pinned archive as the seed."""
import hashlib
import io
import subprocess
import sys
import tarfile
import zipfile
from pathlib import Path

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here.parents[2] / 'desktop'))
from easytier_dist import CACHE, HASHES, VERSION

host = sys.argv[1]
if not host or host.startswith('-'):
    raise ValueError('Specify an SSH host alias')
archive = CACHE / f'easytier-{VERSION}.zip'
if not archive.exists():
    archive = CACHE / f'easytier-linux-x86_64-v{VERSION}.zip'
if hashlib.sha256(archive.read_bytes()).hexdigest() != HASHES['linux-x86_64']:
    raise ValueError('Unexpected EasyTier archive')
with zipfile.ZipFile(archive) as z:
    files = {'image/easytier-web-embed': z.read('easytier-linux-x86_64/easytier-web-embed')}
for src in here.iterdir():
    if src.is_file() and src.name != 'publish.py' and (
            src.name == 'Containerfile' or src.suffix in ('.py', '.sh', '.service', '.nginx', '.conf')):
        name = 'image/Containerfile' if src.name == 'Containerfile' else src.name
        files[name] = src.read_bytes().replace(b'\r\n', b'\n')
stream = io.BytesIO()
with tarfile.open(mode='w:gz', fileobj=stream) as tar:
    for name, data in files.items():
        info = tarfile.TarInfo(name)
        info.size = len(data)
        tar.addfile(info, io.BytesIO(data))
subprocess.run(['ssh', '-o', 'BatchMode=yes', host,
                'umask 077 && mkdir -p ~/.local/share/ictp-web && cd ~/.local/share/ictp-web'
                ' && tar xzf - && sh install.sh'], input=stream.getvalue(), timeout=180, check=True)
