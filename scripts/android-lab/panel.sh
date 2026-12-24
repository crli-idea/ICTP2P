#!/system/bin/sh
# For the x86_64 shell lab, not for installation on a phone.
set -eu
umask 077
cd /data/local/tmp/ictp-app
export PATH="$PWD/bin:$PATH" HOME="$PWD/home" TMPDIR="$PWD/tmp"
export COMPUTERNAME=Android-11 ICTP_ANDROID_LAB=1 ICTP_CLIENT_DIR="$PWD/probe-state"
mkdir -p "$HOME" "$TMPDIR" "$ICTP_CLIENT_DIR"
if [ "${1:-}" = --test ]; then
    exec bin/node guest-plugins.mjs
fi
exec bin/node open-panel.mjs
