#!/usr/bin/env bash
# launch-xwayland.sh — the hybrid: sway's fast capture, X11's fingerprint.
#
# THE PROBLEM THIS SOLVES
# Two things were in tension:
#   - wayvnc is dramatically faster (p50 1.1 ms vs 24.0 ms for x11vnc, because it
#     reads frames straight from the compositor instead of polling X for damage).
#     That matters when a human is watching the screen and solving CAPTCHAs.
#   - But launching Chromium with --ozone-platform=wayland changed 10 fingerprint
#     values: WebGL vendor NVIDIA -> Intel, all five canvas hashes, window geometry.
#     A profile that was fingerprinted as one machine now looks like another.
#
# THE FIX
# Run sway (so wayvnc still gets compositor-speed capture), but launch the browser
# as an ORDINARY X11 CLIENT through XWayland by using --ozone-platform=x11. The
# browser sees an X server exactly as it does under Xvfb, so the X11 fingerprint is
# preserved, while the pixels still land in sway's buffers for wayvnc to grab.
#
# Usage:
#   XW_CDP_PORT=9600 ./launch-xwayland.sh
set -euo pipefail

CDP_PORT="${XW_CDP_PORT:-9600}"
PROFILE="${XW_PROFILE:-/tmp/dw-xwayland-profile}"
PROXY="${XW_PROXY:-http://127.0.0.1:8899}"
BROWSER="${XW_BROWSER:-/root/.local/share/DonutBrowser/binaries/wayfern/150.0.7871.102/chrome}"
BROWSER_DIR="$(dirname "$BROWSER")"
ICD="$BROWSER_DIR/vk_swiftshader_icd.json"

export XDG_RUNTIME_DIR=/run/user/0
export WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-wayland-1}"

log() { printf '\033[36m[xwayland]\033[0m %s\n' "$*"; }

# XWayland must be running so the browser has an X display inside the Wayland session.
if ! pgrep -f "Xwayland :12" >/dev/null 2>&1; then
  log "starting Xwayland on :12"
  Xwayland :12 -retro >/tmp/xwayland.log 2>&1 &
  sleep 3
fi
export DISPLAY=:12

log "browser: $BROWSER"
log "display: $DISPLAY (XWayland inside sway)"

# Note the platform flag: x11, NOT wayland. This is the entire point.
VK_ICD_FILENAMES="$ICD" "$BROWSER" \
  --ozone-platform=x11 \
  --remote-debugging-port="$CDP_PORT" \
  --remote-debugging-address=127.0.0.1 \
  --user-data-dir="$PROFILE" \
  --no-first-run --no-default-browser-check --no-sandbox \
  --use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader \
  --window-size=1920,1080 \
  --window-position=0,0 \
  --proxy-server="$PROXY" \
  >/tmp/dw-xwayland-browser.log 2>&1 &

sleep 7
if curl -sf --max-time 5 "http://127.0.0.1:$CDP_PORT/json/version" >/dev/null; then
  log "CDP live on 127.0.0.1:$CDP_PORT"
  log "wayvnc on 5901 is already capturing this compositor"
else
  echo "browser failed to start — see /tmp/dw-xwayland-browser.log"
  tail -20 /tmp/dw-xwayland-browser.log
  exit 1
fi
