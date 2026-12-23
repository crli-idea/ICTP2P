"""Pin upstream EasyTier archives. Only the user-space core and CLI are needed."""
import hashlib
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / 'artifacts'
VERSION = '2.7.2'
HASHES = {
    'windows-x86_64': 'db80fa6721df18cd2a11df9a9ee5061fc39d6ce2ffca005f213eb2b5d9c8bc95',
    'linux-x86_64': '5778924eea15fc83f5019cbc26f578bb7d20e9e597c9306244d3561304b1329f',
    'linux-aarch64': '61e122eb92a778f8128629ebf4e606ba9f16adf1ca734e0b8a120cef0cd22234',
    'macos-aarch64': '03f862277038030a58b875c2d091a3933727669bc1ad1ec77dda90bd15ccf9ab',
    'macos-x86_64': 'e9b7faff2c159d5a50d4a14c276f9115931d368df1950e717bca9895276f4797',
}


def install(target, dest):
    digest = HASHES[target]
    CACHE.mkdir(exist_ok=True)
    dest.mkdir(parents=True, exist_ok=True)
    name = f'easytier-{target}-v{VERSION}.zip'
    archive = CACHE / name
    legacy = CACHE / f'easytier-{VERSION}.zip'
    if target == 'linux-x86_64' and legacy.exists():
        archive = legacy
    with tempfile.TemporaryDirectory(dir=CACHE) as tmp:
        package = archive if archive.exists() else Path(tmp) / name
        if not package.exists():
            url = f'https://github.com/EasyTier/EasyTier/releases/download/v{VERSION}/{name}'
            subprocess.run(['curl', '-fsSL', '--max-time', '120', '--retry', '2',
                            '-o', package, url], check=True)
        if hashlib.sha256(package.read_bytes()).hexdigest() != digest:
            raise ValueError('Unexpected SHA-256 for ' + name)
        if package != archive:
            package.replace(archive)
        with zipfile.ZipFile(archive) as z:
            files = ['easytier-core', 'easytier-cli']
            if target.startswith('windows'):
                files = [name + '.exe' for name in files] + ['Packet.dll']
            for file in files:
                path = dest / file
                path.write_bytes(z.read(f'easytier-{target}/{file}'))
                path.chmod(0o755)


def bundle(target, stage):
    install(target, stage / 'bin')
    licenses = stage / 'licenses'
    licenses.mkdir(exist_ok=True)
    for src in (ROOT / 'desktop/licenses').glob('EasyTier*'):
        shutil.copy2(src, licenses)


if __name__ == '__main__':
    install(sys.argv[1], Path(sys.argv[2]))
