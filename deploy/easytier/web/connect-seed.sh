#!/bin/bash
set -euo pipefail
cd "$HOME/.local/share/ictp-web"
umask 077
systemctl --user is-active ictp-web ictp-seed
if [[ ! -s seed-machine.env ]]; then
    echo "ET_MACHINE_ID=$(cat /proc/sys/kernel/random/uuid)" > seed-machine.env
fi
dir="$HOME/.config/systemd/user/ictp-seed.service.d"
mkdir -p "$dir"
if [[ -e "$dir/web.conf" ]]; then
    cp "$dir/web.conf" seed-previous.conf
else
    rm -f seed-previous.conf
fi
rollback() {
    if [[ -f seed-previous.conf ]]; then
        cp seed-previous.conf "$dir/web.conf"
    else
        rm -f "$dir/web.conf"
    fi
    systemctl --user daemon-reload
    systemctl --user restart ictp-seed
}
trap rollback ERR
install -m 644 seed-web.conf "$dir/web.conf"
systemctl --user daemon-reload
systemctl --user restart ictp-seed
python3 - <<'PY'
import base64, os, socket, ssl, time
host = 'all.1663543.xyz'
for _ in range(15):
    time.sleep(1)
    with socket.create_connection(('127.0.0.1', 443), timeout=4) as raw:
        with ssl.create_default_context().wrap_socket(raw, server_hostname=host) as tls:
            key = base64.b64encode(os.urandom(16)).decode()
            tls.sendall((f'GET /ictp/seed HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\n'
                         f'Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n').encode())
            if tls.makefile('rb').readline().startswith(b'HTTP/1.1 101 '):
                print('Seed WebSocket ready')
                break
else:
    raise SystemExit('Seed connection failed. Restoring previous unit.')
PY
trap - ERR
