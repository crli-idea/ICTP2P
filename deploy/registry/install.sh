#!/bin/sh
set -eu
umask 077
cd "$HOME/.local/share/ictp-registry"
units="$HOME/.config/systemd/user"
web="$units/ictp-web.service"
conf="$web.d/registry.conf"
mkdir -p releases "$web.d"
# Reuse Nginx's existing loopback upstream without modifying its TLS configuration.
grep -q '127.0.0.1:11211:11211' "$web"
install -m 644 ictp-registry.service "$units/"
install -m 700 registry.new registry.stage
mv -f registry.stage ictp-registry
if [ ! -e "$conf" ]; then
  { echo '[Service]'; echo 'ExecStart='; sed -n '/^ExecStart=/,/^ExecStop=/{ /^ExecStop=/!p; }' "$web" | sed 's/127.0.0.1:11211:11211/127.0.0.1:11212:11211/'; } > "$conf"
  rollback() {
    systemctl --user stop ictp-registry || true
    mv "$conf" registry.failed
    systemctl --user daemon-reload
    systemctl --user restart ictp-web
  }
  trap rollback EXIT
  systemctl --user daemon-reload
  systemctl --user restart ictp-web
fi
systemctl --user daemon-reload
systemctl --user restart ictp-registry
curl --retry 10 --retry-all-errors --retry-delay 1 -fsS http://127.0.0.1:11211/ictp/join -o /dev/null
curl --retry 10 --retry-all-errors --retry-delay 1 -fsS http://127.0.0.1:11211/ -o /dev/null
systemctl --user enable ictp-registry
trap - EXIT
systemctl --user is-active ictp-web ictp-registry ictp-seed
