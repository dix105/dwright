#!/usr/bin/env bash
# launch-visible.sh — run an anti-detect browser on a Linux server with a VNC screen.
#
# WHY NOT wayvnc: wayvnc is a VNC server for wlroots-based *Wayland* compositors.
# It requires sway/wayfire/river/hyprland to be running. A headless automation box
# has no Wayland session at all, and installing a full compositor stack just to see
# a browser window is a lot of moving parts for no benefit. Chromium renders happily
# to X11, so Xvfb + x11vnc is the smaller, better-supported path.
#
# This runs a GENUINELY HEADED browser (no --headless) on a virtual X display, then
# exposes that display over VNC so you can watch and interact — create profiles, log
# in, solve a challenge — while automation drives the same browser over CDP.
#
# Usage:
#   ./scripts/launch-visible.sh                       # defaults
#   DISPLAY_NUM=77 CDP_PORT=9400 ./scripts/launch-visible.sh
#
# Then from your machine:
#   ssh -N -L 5900:127.0.0.1:5900 user@server
#   open a VNC client at localhost:5900
set -euo pipefail

DISPLAY_NUM="${DISPLAY_NUM:-77}"
CDP_PORT="${CDP_PORT:-9400}"
VNC_PORT="${VNC_PORT:-5900}"
NOVNC_PORT="${NOVNC_PORT:-6080}"
SCREEN="${SCREEN:-1920x1080x24}"
PROFILE_DIR="${PROFILE_DIR:-/tmp/dw-visible-profile}"
PROXY="${PROXY:-}"                      # e.g. http://127.0.0.1:8899
BROWSER="${BROWSER:-}"                  # path to chrome binary; auto-detected if empty
VNC_PASS="${VNC_PASS:-}"                # if set, require this password

log() { printf '\033[36m[launch]\033[0m %s\n' "$*"; }

# --- locate a browser -------------------------------------------------------
if [ -z "$BROWSER" ]; then
  for c in \
    "$HOME/.local/share/DonutBrowser/binaries"/*/*/chrome \
    "$HOME/.cache/ms-playwright"/chromium-*/chrome-linux64/chrome \
    /usr/bin/google-chrome /usr/bin/chromium /usr/bin/chromium-browser
  do
    [ -x "$c" ] && BROWSER="$c" && break
  done
fi
[ -x "${BROWSER:-}" ] || { echo "no browser found; set BROWSER=/path/to/chrome"; exit 1; }
BROWSER_DIR="$(dirname "$BROWSER")"
log "browser: $BROWSER"

# --- WebGL: write the Vulkan ICD manifest Chromium ships without ------------
# Without this, WebGL reports "Canvas has no webgl context" on a GPU-less host,
# which is a loud bot signal. See README.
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
  log "wrote missing Vulkan ICD manifest -> $ICD"
fi

# --- start the virtual display ---------------------------------------------
if ! xdpyinfo -display ":$DISPLAY_NUM" >/dev/null 2>&1; then
  log "starting Xvfb on :$DISPLAY_NUM ($SCREEN)"
  Xvfb ":$DISPLAY_NUM" -screen 0 "$SCREEN" +extension GLX +extension RANDR +render -nolisten tcp &
  sleep 2
else
  log "reusing existing display :$DISPLAY_NUM"
fi
export DISPLAY=":$DISPLAY_NUM"

# A window manager makes the session behave like a real desktop: windows get
# decorations and focus handling, which some sites check via window dimensions.
if command -v openbox >/dev/null 2>&1; then
  pgrep -f "openbox.*$DISPLAY_NUM" >/dev/null || { openbox & sleep 1; log "openbox started"; }
fi

# --- launch the browser (HEADED — no --headless anywhere) -------------------
ARGS=(
  --remote-debugging-port="$CDP_PORT"
  --remote-debugging-address=127.0.0.1
  --user-data-dir="$PROFILE_DIR"
  --no-first-run --no-default-browser-check --no-sandbox
  --use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader
  --window-size=1920,1080
)
[ -n "$PROXY" ] && ARGS+=(--proxy-server="$PROXY")

log "launching browser, CDP on 127.0.0.1:$CDP_PORT"
VK_ICD_FILENAMES="$ICD" "$BROWSER" "${ARGS[@]}" >/tmp/dw-browser.log 2>&1 &
BROWSER_PID=$!
sleep 6

if ! curl -sf --max-time 5 "http://127.0.0.1:$CDP_PORT/json/version" >/dev/null; then
  echo "browser failed to expose CDP — see /tmp/dw-browser.log"; exit 1
fi
log "CDP is live: $(curl -s "http://127.0.0.1:$CDP_PORT/json/version" | grep -o '"Browser":[^,]*')"

# --- expose the display over VNC -------------------------------------------
X11VNC_ARGS=(-display ":$DISPLAY_NUM" -rfbport "$VNC_PORT" -localhost -forever -shared -noxdamage -quiet)
if [ -n "$VNC_PASS" ]; then
  mkdir -p "$HOME/.vnc"
  x11vnc -storepasswd "$VNC_PASS" "$HOME/.vnc/passwd" >/dev/null 2>&1
  X11VNC_ARGS+=(-rfbauth "$HOME/.vnc/passwd")
  log "VNC password auth enabled"
else
  X11VNC_ARGS+=(-nopw)
  log "VNC has NO password — bound to localhost only, tunnel over SSH"
fi

pkill -f "x11vnc.*rfbport $VNC_PORT" 2>/dev/null || true
x11vnc "${X11VNC_ARGS[@]}" >/tmp/dw-x11vnc.log 2>&1 &
sleep 2
log "VNC listening on 127.0.0.1:$VNC_PORT"

# --- optional browser-based client -----------------------------------------
if command -v websockify >/dev/null 2>&1 && [ -d /usr/share/novnc ]; then
  pkill -f "websockify.*$NOVNC_PORT" 2>/dev/null || true
  websockify --web=/usr/share/novnc "$NOVNC_PORT" "127.0.0.1:$VNC_PORT" >/tmp/dw-novnc.log 2>&1 &
  sleep 1
  log "noVNC (browser client) on 127.0.0.1:$NOVNC_PORT/vnc.html"
fi

cat <<EOF

  ready
  ------------------------------------------------------------------
  CDP        http://127.0.0.1:$CDP_PORT      (DW_CDP for dwright)
  VNC        127.0.0.1:$VNC_PORT
  noVNC      http://127.0.0.1:$NOVNC_PORT/vnc.html
  display    :$DISPLAY_NUM   profile $PROFILE_DIR

  From your machine:
    ssh -N -L $VNC_PORT:127.0.0.1:$VNC_PORT -L $NOVNC_PORT:127.0.0.1:$NOVNC_PORT user@server
    then open a VNC client at localhost:$VNC_PORT
    or browse to http://localhost:$NOVNC_PORT/vnc.html

  Drive it:
    DW_CDP=http://127.0.0.1:$CDP_PORT node examples/structured-extract.js
  ------------------------------------------------------------------
EOF
