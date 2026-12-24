"""Deploy the Rust registry and its embedded web console."""
import argparse, io, subprocess, tarfile
from pathlib import Path
here = Path(__file__).resolve().parent
root = here.parents[1]
parser = argparse.ArgumentParser()
parser.add_argument('host')
parser.add_argument('--binary',type=Path)
args = parser.parse_args()
host = args.host
if not host or host.startswith('-'):
    raise ValueError('Specify an SSH host alias')
binary = args.binary
if not binary:
    subprocess.run(['docker','run','--rm','--cpus=1','--memory=1g',
        '-v',f'{root}/cmd/registry:/app:ro','-v',f'{root}/artifacts:/out',
        '-v','ictp-registry-cargo:/usr/local/cargo/registry',
        '-w','/app','rust:bookworm','cargo','build','--release',
        '--locked','--target-dir','/out/registry-target','-j','1'],check=True)
    binary = root/'artifacts/registry-target/release/ictp-registry'
if binary.read_bytes()[:4] != b'\x7fELF':
    raise ValueError('Expected a Linux executable')
stream = io.BytesIO()
with tarfile.open(mode='w:gz', fileobj=stream) as tar:
    tar.add(binary,arcname='registry.new')
    for name in ['install.sh','ictp-registry.service']:
        data=(here/name).read_bytes().replace(b'\r\n',b'\n')
        info=tarfile.TarInfo(name)
        info.size=len(data)
        tar.addfile(info,io.BytesIO(data))
subprocess.run(['ssh','-o','BatchMode=yes',host,'umask 077 && mkdir -p ~/.local/share/ictp-registry && cd ~/.local/share/ictp-registry && tar xzf - && sh install.sh'],input=stream.getvalue(),check=True,timeout=120)
