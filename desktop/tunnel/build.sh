#!/bin/sh
set -eu
cd /app/desktop/tunnel
export CGO_ENABLED=0
mkdir -p /dist/bin /dist/licenses
cp /usr/local/go/LICENSE /dist/licenses/LICENSE-Go.txt
case "$GOOS" in
  windows) name=ictp-tunnel.exe ;;
  linux) name=ictp-tunnel ;;
  *) exit 1 ;;
esac
go build -mod=readonly -ldflags='-s -w' -o "/dist/bin/$name" .
go list -mod=readonly -deps -f '{{if .Module}}{{if not .Module.Main}}{{.Module.Path}} {{.Module.Dir}}{{end}}{{end}}' . |
  sort -u | while read -r module dir; do
    case "$dir" in
      /go/pkg/mod/*) cp "$dir/LICENSE" "/dist/licenses/LICENSE-tunnel-${module##*/}.txt" ;;
    esac
  done
