#!/bin/sh
set -eu
umask 077
cd "$HOME/.local/share/ictp-registry"
units="$HOME/.config/systemd/user"
mkdir -p "$units"
backup=$(mktemp -d "$PWD/rollback.XXXXXXXX")
for f in ictp-registry registry.json; do
    if [ -f "$f" ]; then cp -p "$f" "$backup/"; fi
done
if [ -f "$units/ictp-registry.service" ]; then cp -p "$units/ictp-registry.service" "$backup/"; fi
if [ ! -s admin-password ]; then
    if [ -s "$HOME/.local/share/ictp-web/admin-password" ]; then
        install -m 600 "$HOME/.local/share/ictp-web/admin-password" admin-password
    else
        openssl rand -hex 24 >admin-password
    fi
fi
rollback() {
    if [ -x "$backup/ictp-registry" ] && [ -f "$backup/ictp-registry.service" ]; then
        install -m 700 "$backup/ictp-registry" registry.stage
        mv -f registry.stage ictp-registry
        install -m 644 "$backup/ictp-registry.service" "$units/"
        systemctl --user daemon-reload
        systemctl --user restart ictp-registry
    fi
}
trap rollback EXIT
install -m 644 ictp-registry.service "$units/"
install -m 700 registry.new registry.stage
mv -f registry.stage ictp-registry
systemctl --user daemon-reload
systemctl --user restart ictp-registry
curl --retry 8 --retry-all-errors --retry-delay 1 -fsS http://127.0.0.1:11211/ictp/join -o /dev/null
curl -fsS http://127.0.0.1:11211/ | grep -q 'console.js'
test "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:11211/ictp/console/networks)" = 403
systemctl --user enable ictp-registry
systemctl --user is-active ictp-registry
trap - EXIT
echo "Backup: $backup"
