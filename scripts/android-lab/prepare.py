"""Download the Linux SDK archives for the local x86_64 Android lab."""
import hashlib
import os
import shutil
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

root = Path(__file__).resolve().parents[2] / "artifacts/vm/android"
repository = "https://dl.google.com/android/repository/"
chunksize = 4 * 1024 * 1024
archives = [
    ("emulator-linux_x64-16970787.zip", 350068887),
    ("platform-tools_r37.0.3-linux.zip", 9571024),
    ("sys-img/android/x86_64-30_r11.zip", 676379777),
]
hashes = {name: digest for digest, name in
          (line.split() for line in Path(__file__).with_name("SHA256SUMS").read_text().splitlines())}


def verify(path, expected):
    with path.open("rb") as src:
        return hashlib.file_digest(src, "sha256").hexdigest() == expected


def download(url, size):
    dest = root / Path(url).name
    expected = hashes[dest.name]
    if dest.exists():
        if verify(dest, expected):
            print("Verified", dest.name)
            return
        raise ValueError(f"Existing file failed verification: {dest}")

    def part(start):
        end = min(start + chunksize, size) - 1
        cmd = ["curl", "-fsSL", "--retry", "3", "--connect-timeout", "15", "--max-time", "120",
               "--max-filesize", str(chunksize), "--range", f"{start}-{end}", repository + url]
        data = subprocess.check_output(cmd)
        if len(data) != end - start + 1:
            raise ValueError(f"Unexpected range length at byte {start}")
        return start, data

    print("Downloading", dest.name, flush=True)
    with tempfile.TemporaryDirectory(dir=root) as stage:
        temp = Path(stage) / dest.name
        with temp.open("wb") as out, ThreadPoolExecutor(max_workers=8) as pool:
            for job in as_completed([pool.submit(part, i) for i in range(0, size, chunksize)]):
                offset, data = job.result()
                out.seek(offset)
                out.write(data)
        if not verify(temp, expected):
            raise ValueError(f"Checksum mismatch for {dest.name}")
        os.replace(temp, dest)


if __name__ == "__main__":
    if not shutil.which("curl"):
        raise SystemExit("curl is required")
    root.mkdir(parents=True, exist_ok=True)
    for archive in archives:
        download(*archive)
