#!/bin/bash
set -eu
mkdir -p "$ANDROID_AVD_HOME/lab.avd" "$HOME/.android"
cd "$ANDROID_AVD_HOME"
# A previous container may have left emulator PID files in the volume.
# Hold a host filesystem lock for the entire lifetime of this instance.
exec 9>.lab.lock
flock -n 9 || { echo 'Android lab volume is already in use' >&2; exit 1; }
rm -f lab.avd/hardware-qemu.ini.lock lab.avd/multiinstance.lock
cat >lab.ini <<EOF
avd.ini.encoding=UTF-8
path=$ANDROID_AVD_HOME/lab.avd
target=android-30
EOF
cat >lab.avd/config.ini <<EOF
AvdId=lab
avd.ini.displayname=ICTP Android
abi.type=x86_64
hw.cpu.arch=x86_64
hw.cpu.ncore=1
hw.ramSize=2048
hw.lcd.width=480
hw.lcd.height=800
hw.lcd.density=200
hw.keyboard=yes
hw.gpu.enabled=yes
hw.gpu.mode=swiftshader
hw.audioInput=no
hw.audioOutput=no
hw.camera.back=none
hw.camera.front=none
hw.mainKeys=no
disk.dataPartition.size=2G
image.sysdir.1=system-images/android-30/default/x86_64/
tag.id=default
tag.display=Default
showDeviceFrame=no
EOF
adb start-server
socat TCP4-LISTEN:15555,reuseaddr,fork TCP4:127.0.0.1:5555 &
python3 -u /lab/console.py &
emulator -avd lab -port 5554 -no-window -no-audio -accel off \
  -gpu swiftshader -no-snapshot -no-boot-anim -no-metrics \
  -feature -Vulkan -camera-front none -camera-back none -show-kernel \
  -qemu -accel tcg,thread=single -icount shift=2,sleep=on -rtc clock=vm &
pid=$!
# Only the prepared lab volume contains the optional plugin client.
(
  adb -s emulator-5554 wait-for-device
  until [ "$(adb -s emulator-5554 shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; do
    sleep 10
  done
  adb -s emulator-5554 shell 'if test -f /data/local/tmp/ictp-app/panel.sh; then sh /data/local/tmp/ictp-app/panel.sh; fi'
) &
shutdown() {
  adb -s emulator-5554 emu kill >/dev/null 2>&1 || kill -TERM "$pid" 2>/dev/null || true
  wait "$pid" || true
}
trap shutdown TERM INT
wait "$pid"
