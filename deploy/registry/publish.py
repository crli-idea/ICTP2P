"""Install the local Go registry behind the existing EasyTier Web HTTPS upstream."""
import io, subprocess, sys, tarfile
from pathlib import Path
here = Path(__file__).resolve().parent
root = here.parents[1]
host = sys.argv[1]
if not host or host.startswith('-'):
    raise ValueError('Specify an SSH host alias')
subprocess.run(['docker','run','--rm','-v',f'{root}:/app','-v','ictp-go-build:/root/.cache/go-build','-e','CGO_ENABLED=0','-w','/app','golang:1.27.3-alpine','go','build','-ldflags=-s -w','-o','artifacts/ictp-registry','./cmd/registry'],check=True)
stream = io.BytesIO()
with tarfile.open(mode='w:gz', fileobj=stream) as tar:
    tar.add(root/'artifacts/ictp-registry',arcname='registry.new')
    for name in ['install.sh','ictp-registry.service']:
        data=(here/name).read_bytes().replace(b'\r\n',b'\n')
        info=tarfile.TarInfo(name)
        info.size=len(data)
        tar.addfile(info,io.BytesIO(data))
subprocess.run(['ssh','-o','BatchMode=yes',host,'umask 077 && mkdir -p ~/.local/share/ictp-registry && cd ~/.local/share/ictp-registry && tar xzf - && sh install.sh'],input=stream.getvalue(),check=True,timeout=120)
