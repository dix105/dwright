#!/usr/bin/env bash
# launch-wayvnc.sh — headed anti-detect browser on a Linux server, viewed over wayvnc.
#
# WHY THIS EXISTS ALONGSIDE launch-visible.sh
# launch-visible.sh uses Xvfb + x11vnc, which works everywhere and needs no compositor.
# But x11vnc discovers screen changes by POLLING the X server for damage, and that
# polling dominates interactive latency. wayvnc instead receives frames from the
# compositor via wlr-screencopy, so updates arrive as they are produced.
#
# Measured on this stack, 1920x1080, localhost, with the screen actively scrolling:
#
#                    x11vnc      wayvnc
#   full frame       825.8 ms    42.2 ms     20x faster
#   p50 incremental   24.0 ms     1.1 ms     22x faster
#   p95 incremental  296.5 ms   495.1 ms     x11vnc better on the tail
#   bytes/update      23.9 KB    16.6 KB     31% less data
#
# The p50 is what a human feels. If you watch sessions and solve CAPTCHAs by hand,
# use this script. For unattended automation where nobody looks at the screen, the
# X11 path is simpler and the latency is irrelevant — use launch-visible.sh.
#
# FINGERPRINT NOTE
# The browser's GPU/canvas identity is generated per PROFILE DIRECTORY on first launch
# and persists there. It does not come from the display server: an existing profile
# keeps its fingerprint when moved between X11 and Wayland. A *copied* profile dir,
# however, re-rolls a fresh identity on first run — so copy profiles deliberately, not
# casually.
#
# Usage:
#   ./scripts/launch-wayvnc.sh
#   CDP_PORT=9500 VNC_PORT=5901 PROFILE_DIR=/srv/profiles/acct1 ./scripts/launch-wayvnc.sh
set -euo pipefail

CDP_PORT="${CDP_PORT:-9500}"
VNC_PORT="${VNC_PORT:-5901}"
PROFILE_DIR="${PROFILE_DIR:-/tmp/dw-wayland-profile}"
PROXY="${PROXY:-}"                       # e.g. http://127.0.0.1:8899
SCREEN_W="${SCREEN_W:-1920}"
SCREEN_H="${SCREEN_H:-1080}"
BROWSER="${BROWSER:-}"
SWAY_CONF="${SWAY_CONF:-/tmp/dw-sway.conf}"

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/0}"
export WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-wayland-1}"

log() { printf '\033[36m[wayvnc]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[wayvnc]\033[0m %s\n' "$*" >&2; exit 1; }

for bin in sway wayvnc; do
  command -v "$bin" >/dev/null 2>&1 || die "$bin not installed (apt-get install -y sway wayvnc seatd)"
done

# --- locate a browser -------------------------------------------------------
if [ -z "$BROWSER" ]; then
  for c in \
    "$HOME/.local/share/DonutBrowser/binaries"/*/*/chrome \
    "$HOME/.cache/ms-playwright"/chromium-*/chrome-linux64/chrome \
    /usr/bin/google-chrome /usr/bin/chromium
  do
    [ -x "$c" ] && BROWSER="$c" && break
  done
fi
[ -x "${BROWSER:-}" ] || die "no browser found; set BROWSER=/path/to/chrome"
BROWSER_DIR="$(dirname "$BROWSER")"
log "browser: $BROWSER"

# --- WebGL: write the Vulkan ICD manifest Chromium ships without ------------
# Without it, WebGL reports "Canvas has no webgl context" on a GPU-less host, which
# is a loud bot signal. Chromium bundles libvk_swiftshader.so but no ICD manifest.
ICD="$BROWSER_DIR/vk_swiftshader_icd.json"
if [ -f "$BROWSER_DIR/libvk_swiftshader.so" ] && [ ! -f "$ICD" ]; then
  cat > "$ICD" <<EOF
{
    "file_format_version": "1.0.0",
    "ICD": {
        "library_path": "$BROWSER_DIR/libvk_swiftshader.so",
        "api_version": "1.0.5"
    }
}
EOF
  log "wrote missing Vulkan ICD manifest"
fi

# --- sway config ------------------------------------------------------------
# The window rules matter: without them the browser opens as a tiled window that
# does not fill the output, which is both bad to look at and a geometry
# inconsistency in the fingerprint. Match on every app_id/class Chromium might
# present, and force fullscreen with no border or gaps.
cat > "$SWAY_CONF" <<EOF
output HEADLESS-1 resolution ${SCREEN_W}x${SCREEN_H} position 0,0
output * bg #101014 solid_color
default_border none
default_floating_border none
titlebar_padding 0
gaps inner 0
gaps outer 0
focus_follows_mouse no

for_window [app_id="chromium-browser"] floating disable, border none, fullscreen enable
for_window [app_id="chromium"]         floating disable, border none, fullscreen enable
for_window [app_id="^chrome"]          floating disable, border none, fullscreen enable
for_window [class="Chromium"]          floating disable, border none, fullscreen enable
for_window [class="Google-chrome"]     floating disable, border none, fullscreen enable
EOF

# --- start sway headless ----------------------------------------------------
if ! swaymsg -t get_version >/dev/null 2>&1; then
  log "starting sway (headless backend, ${SCREEN_W}x${SCREEN_H})"
  WLR_BACKENDS=headless \
  WLR_LIBINPUT_NO_DEVICES=1 \
  WLR_RENDERER=pixman \
  sway -c "$SWAY_CONF" >/tmp/dw-sway.log 2>&1 &
  for i in $(seq 1 20); do
    sleep 1
    swaymsg -t get_version >/dev/null 2>&1 && break
  done
  swaymsg -t get_version >/dev/null 2>&1 || die "sway failed to start — see /tmp/dw-sway.log"
else
  log "reusing running sway"
  swaymsg reload >/dev/null 2>&1 || true
fi

# --- launch the browser (HEADED — no --headless anywhere) -------------------
if curl -sf --max-time 3 "http://127.0.0.1:$CDP_PORT/json/version" >/dev/null 2>&1; then
  log "browser already listening on $CDP_PORT, reusing"
else
  # A copied profile carries the previous instance's singleton lock, which makes a
  # fresh launch silently hand off to the running browser instead of starting.
  rm -f "$PROFILE_DIR"/Singleton* 2>/dev/null || true

  ARGS=(
    --ozone-platform=wayland
    --enable-features=UseOzonePlatform
    --remote-debugging-port="$CDP_PORT"
    --remote-debugging-address=127.0.0.1
    --user-data-dir="$PROFILE_DIR"
    --no-first-run --no-default-browser-check --no-sandbox
    --use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader
    --window-size="${SCREEN_W},${SCREEN_H}"
    --window-position=0,0
    --start-maximized
    --start-fullscreen
  )
  [ -n "$PROXY" ] && ARGS+=(--proxy-server="$PROXY")

  log "launching browser, CDP on 127.0.0.1:$CDP_PORT"
  VK_ICD_FILENAMES="$ICD" "$BROWSER" "${ARGS[@]}" >/tmp/dw-wayland-browser.log 2>&1 &
  for i in $(seq 1 15); do
    sleep 1
    curl -sf --max-time 3 "http://127.0.0.1:$CDP_PORT/json/version" >/dev/null 2>&1 && break
  done
  curl -sf --max-time 3 "http://127.0.0.1:$CDP_PORT/json/version" >/dev/null 2>&1 \
    || die "browser failed to expose CDP — see /tmp/dw-wayland-browser.log"
fi

# --- match the display to the profile's spoofed window size --------------
# Wayfern randomises the window dimensions it reports to JavaScript, per profile.
# But it only spoofs the JS properties — the page still RENDERS at the full display
# size, so document.documentElement.clientWidth stays at the real width. That yields
# an impossible combination (a 1869px document inside a 960px viewport) which no real
# browser can produce.
#
# Rather than override the spoof (which would fight the anti-detect layer and is
# itself detectable), shrink the compositor output to whatever the profile claims.
# Then the render genuinely matches the claim and every value is consistent.
if [ "${FIT_SCREEN:-1}" = "1" ] && [ -f "$(dirname "$0")/../examples/fit-screen.js" ]; then
  log "matching display to the profile's reported window size"
  DW_CDP="http://127.0.0.1:$CDP_PORT" SWAY_OUTPUT=HEADLESS-1 \
    node "$(dirname "$0")/../examples/fit-screen.js" --apply 2>&1 \
    | sed 's/^/  /' || log "fit-screen skipped (non-fatal)"
fi

GEOM="$(swaymsg -t get_outputs 2>/dev/null | grep -o '"width": [0-9]*' | head -1)"
log "compositor output: $GEOM"

# --- start wayvnc -----------------------------------------------------------
if ss -tln 2>/dev/null | grep -q ":$VNC_PORT "; then
  log "wayvnc already listening on $VNC_PORT"
else
  log "starting wayvnc on 127.0.0.1:$VNC_PORT"
  wayvnc --log-level=info 127.0.0.1 "$VNC_PORT" >/tmp/dw-wayvnc.log 2>&1 &
  sleep 2
  ss -tln 2>/dev/null | grep -q ":$VNC_PORT " || die "wayvnc failed — see /tmp/dw-wayvnc.log"
fi

cat <<EOF

  ready
  ------------------------------------------------------------------
  CDP      http://127.0.0.1:$CDP_PORT     (export DW_CDP to use the harness)
  VNC      127.0.0.1:$VNC_PORT            (wayvnc, localhost only)
  profile  $PROFILE_DIR
  screen   ${SCREEN_W}x${SCREEN_H}

  View it:
    ssh -N -L $VNC_PORT:127.0.0.1:$VNC_PORT user@server
    then point a VNC client at localhost:$VNC_PORT

  Drive it:
    DW_CDP=http://127.0.0.1:$CDP_PORT node examples/structured-extract.js

  Measure it:
    DW_CDP=http://127.0.0.1:$CDP_PORT SECONDS=40 node examples/vnc-load.js &
    VNC_PORT=$VNC_PORT ROUNDS=20 node examples/vnc-bench.js
  ------------------------------------------------------------------
EOF
