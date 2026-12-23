"""Package the Linux x64 CLI, application tunnel and optional Control binary."""
import subprocess
import tarfile
import tempfile
from pathlib import Path
from easytier_dist import bundle

root = Path(__file__).resolve().parents[1]
out = root / 'artifacts' / 'ICTP2P-Linux-x64.tar.gz'
out.parent.mkdir(exist_ok=True)
with tempfile.TemporaryDirectory(prefix='ictp-linux-') as tmp:
    dist = Path(tmp)
    docker = ['docker', 'run', '--rm', '-v', f'{root}:/app:ro', '-v', f'{dist}:/dist',
              '-v', 'ictp-go-build:/root/.cache/go-build', '-v', 'ictp-go-mod:/go/pkg/mod',
              '-e', 'GOOS=linux', '-e', 'GOARCH=amd64', '-e', 'CGO_ENABLED=0',
              '-w', '/app', 'golang:1.27.3-alpine']
    subprocess.run([*docker, 'sh', 'desktop/tunnel/build.sh'], check=True)
    subprocess.run([*docker, 'go', 'build', '-ldflags=-s -w', '-o', '/dist/bin/control', './cmd/control'], check=True)
    bundle('linux-x86_64',dist)
    def permissions(entry):
        entry.mode = 0o755 if entry.isdir() or '/bin/' in entry.name else 0o644
        return entry
    with tarfile.open(out, 'w:gz') as archive:
        for name in ['src', 'web', 'package.json', 'README.md', 'bin', 'licenses']:
            directory = dist if name in ('bin','licenses') else root
            archive.add(directory / name, 'ICTP2P/' + name, filter=permissions)
print(out, out.stat().st_size)
