#!/bin/sh
# Streams over the USB cable while `opencloudxr serve` runs, for places with weak
# Wi-Fi. Connect the headset by USB, run this, and add
#   wt=https%3A%2F%2F127.0.0.1%3A4433%2Fq72b
# to the viewer link in place of the wt= it has. Ctrl-C stops it and cleans up.
set -eu
cd "$(dirname "$0")/../.."
bin=$(mktemp -d)
headset=/data/local/tmp/usblink
links=
cleanup() {
  trap - EXIT INT TERM
  adb shell "pkill -f '^$headset'; rm -f $headset" || true
  adb reverse --remove tcp:4434 || true
  kill $links 2>/dev/null || true
  rm -r "$bin"
}
go build -o "$bin/host" ./tools/usblink
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -o "$bin/headset" ./tools/usblink
trap cleanup EXIT INT TERM
adb push "$bin/headset" "$headset" >/dev/null
adb shell chmod 755 "$headset"
adb reverse tcp:4434 tcp:4434 >/dev/null
"$bin/host" &
links=$!
adb shell "$headset" -headset &
links="$links $!"
echo "USB link ready on 127.0.0.1:4433 in the headset."
wait
