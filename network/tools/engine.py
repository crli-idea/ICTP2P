"""Fetch the pinned, unmodified EasyTier runtime for a local test bundle."""
import argparse
import hashlib
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path

DIGESTS = {
    "windows": "db80fa6721df18cd2a11df9a9ee5061fc39d6ce2ffca005f213eb2b5d9c8bc95",
    "linux": "5778924eea15fc83f5019cbc26f578bb7d20e9e597c9306244d3561304b1329f",
}
VERSION = "2.7.2"


def fetch(platform, dest):
    dest.mkdir(parents=True, exist_ok=True)
    archive = f"easytier-{platform}-x86_64-v{VERSION}.zip"
    url = f"https://github.com/EasyTier/EasyTier/releases/download/v{VERSION}/{archive}"
    names = ["easytier-core", "easytier-cli"]
    if platform == "windows":
        names = [name + ".exe" for name in names] + ["Packet.dll"]
    with tempfile.TemporaryDirectory(dir=dest) as tmp:
        path = Path(tmp) / archive
        subprocess.run(["curl", "-fsSL", "--retry", "2", "--max-time", "120",
                        "--proto", "=https", "-o", path, url], check=True)
        if hashlib.sha256(path.read_bytes()).hexdigest() != DIGESTS[platform]:
            raise ValueError("unexpected EasyTier archive digest")
        with zipfile.ZipFile(path) as z:
            files = {Path(s).name.lower(): s for s in z.namelist()}
            for name in names:
                with z.open(files[name.lower()]) as src, (dest / name).open("wb") as out:
                    shutil.copyfileobj(src, out)
                (dest / name).chmod(0o755)
    print("verified", archive, dest)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", choices=DIGESTS)
    parser.add_argument("dest", type=Path)
    args = parser.parse_args()
    fetch(args.platform, args.dest)
