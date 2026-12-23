#!/bin/sh
set -eu
cd "$HOME/.local/share/ictp-seed"
umask 077
sha256sum -c SHA256SUMS
if [ ! -s seed.env ]; then
    printf 'ET_NETWORK_SECRET=%s\n' "$(openssl rand -hex 32)" >seed.env
fi
chmod 755 image/easytier-core
podman build --network=none --pull=never -t localhost/ictp-seed:2.7.2 image
mkdir -p "$HOME/.config/systemd/user"
install -m 644 ictp-seed.service "$HOME/.config/systemd/user/ictp-seed.service"
systemctl --user daemon-reload
systemctl --user enable ictp-seed.service
systemctl --user restart ictp-seed.service
sleep 2
systemctl --user is-active ictp-seed.service
podman exec ictp-seed /easytier-core --version
podman port ictp-seed
