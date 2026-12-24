#!/usr/bin/env bash
# Insert the WebSocket route only in the existing all.1663543.xyz TLS vhost.
set -euo pipefail
cd "$HOME/.local/share/ictp-seed"
umask 077
site=/etc/nginx/conf.d/1663543.conf
host=all.1663543.xyz
tmp=$(mktemp -d)
trap 'rm -f "$tmp/current" "$tmp/next"; rmdir "$tmp"' EXIT
sha256sum -c SHA256SUMS
systemctl --user is-active ictp-seed
cp "$site" "$tmp/current"
python3 - "$tmp/current" "$tmp/next" <<'PY'
from pathlib import Path
import sys
src, dst = map(Path, sys.argv[1:])
text = src.read_text()
snippet = Path("seed.nginx").read_text().rstrip() + "\n\n"
servers = text.split("server {")
matches = [i for i,s in enumerate(servers) if "server_name all.1663543.xyz;" in s and "listen 443 ssl;" in s]
if len(matches) != 1:
    raise SystemExit("Expected one all.1663543.xyz TLS server")
i = matches[0]
anchor = "    location = / {"
if snippet not in servers[i]:
    if "/ictp/seed" in servers[i] or servers[i].count(anchor) != 1:
        raise SystemExit("Check existing seed location and portal configuration")
    servers[i] = servers[i].replace(anchor, snippet + anchor)
dst.write_text("server {".join(servers))
PY
diff -u "$tmp/current" "$tmp/next" || test "$?" = 1
if [[ ${1:-} == --check ]]; then exit 0; fi
sudo -v
sudo nginx -t
cmp "$site" "$tmp/current"
backup=$(sudo mktemp /var/backups/ictp-https.XXXXXXXX)
sudo cp -p "$site" "$backup"
echo "Backup: $backup"
rollback() {
    sudo install -m 0644 "$backup" "$site"
    sudo nginx -t && sudo systemctl reload nginx
}
trap rollback ERR
sudo install -m 0644 "$tmp/next" "$site"
sudo nginx -t
sudo systemctl reload nginx
sleep 1
curl -fsS --max-time 8 --resolve "$host:443:127.0.0.1" "https://$host/" >/dev/null
test "$(curl -sS --max-time 8 --resolve "$host:443:127.0.0.1" -o /dev/null -w '%{http_code}' "https://$host/ictp/seed")" = 426
python3 - <<'PY'
import base64, os, socket, ssl
host = "all.1663543.xyz"
with socket.create_connection(("127.0.0.1",443), timeout=8) as raw:
    with ssl.create_default_context().wrap_socket(raw,server_hostname=host) as tls:
        key = base64.b64encode(os.urandom(16)).decode()
        tls.sendall((f"GET /ictp/seed HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\n"
                     f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        status = tls.makefile("rb").readline()
        if not status.startswith(b"HTTP/1.1 101 "):
            raise SystemExit(f"Unexpected response: {status!r}")
PY
trap - ERR
echo "Ready: wss://$host/ictp/seed"
