#!/bin/sh
set -eu
umask 077
cd "$HOME/.local/share/ictp-web"
if [ -e initialized ] && [ ! -s data/et.db ]; then
    echo "Missing existing database, restore it before restarting" >&2
    exit 1
fi
mkdir -p data "$HOME/.config/systemd/user"
chmod 755 image/easytier-web-embed
podman build --network=none --pull=never -t localhost/ictp-web:2.7.2 image
podman network exists ictp-management || podman network create --subnet 10.89.73.0/24 ictp-management
install -m 644 ictp-web.service "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user restart ictp-web
curl -fsS --retry 12 --retry-delay 1 --retry-all-errors http://127.0.0.1:11211/ -o /dev/null
python3 accounts.py
systemctl --user enable ictp-web
podman port ictp-web
