#!/bin/sh
set -eu
out="$PWD/hscontrol/console/downloads"
mkdir -p "$out"
cd /tmp/tool
for os in linux windows darwin; do
  for arch in amd64 arm64; do
    name="ictp-ssh-$os-$arch"
    if [ "$os" = windows ]; then name="$name.exe"; fi
    CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -mod=readonly -ldflags="-s -w" -o "$out/$name" .
  done
done
cd "$out"
sha256sum ictp-ssh-* > SHA256SUMS
