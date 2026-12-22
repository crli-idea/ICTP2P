#!/bin/sh
# Run from the patched Headscale source tree, using its pinned Tailscale module.
set -eu
out=hscontrol/console/vendor
mkdir -p "$out" /tmp/browser-client
go mod download tailscale.com
tsdir=$(go list -mod=readonly -m -f '{{.Dir}}' tailscale.com)
cp "$tsdir/cmd/tsconnect/wasm/wasm_js.go" /tmp/browser-client/
patch -d /tmp/browser-client -p1 < /tmp/ssh.patch
GOOS=js GOARCH=wasm CGO_ENABLED=0 go build -trimpath -mod=readonly -ldflags=-s \
    -o /tmp/client.wasm /tmp/browser-client/wasm_js.go
gzip -n -c -9 /tmp/client.wasm > "$out/client.wasm.gz"
cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" "$out/"
cp "$(go env GOROOT)/LICENSE" "$out/go-license.txt"
cp "$tsdir/LICENSE" "$out/tailscale-license.txt"
tar -xOzf /tmp/xterm.tgz package/lib/xterm.mjs > "$out/xterm.js"
tar -xOzf /tmp/xterm.tgz package/css/xterm.css > "$out/xterm.css"
tar -xOzf /tmp/xterm.tgz package/LICENSE > "$out/xterm-license.txt"
tar -xOzf /tmp/fit.tgz package/lib/addon-fit.mjs > "$out/fit.js"
tar -xOzf /tmp/fit.tgz package/LICENSE > "$out/fit-license.txt"
