#!/usr/bin/env bash
set -euo pipefail
export XDG_RUNTIME_DIR=/run/user/0
export WAYLAND_DISPLAY=wayland-1
export XDG_SESSION_TYPE=wayland
export GDK_BACKEND=wayland
export QT_QPA_PLATFORM=wayland

CHROME_DIR=/root/.local/share/DonutBrowser/binaries/wayfern/150.0.7871.102
export VK_ICD_FILENAMES="$CHROME_DIR/vk_swiftshader_icd.json"
export LIBGL_ALWAYS_SOFTWARE=1

PROFILE=/tmp/dw-wayland-profile
CDP_PORT=9500

exec "$CHROME_DIR/chrome" \
  --user-data-dir="$PROFILE" \
  --remote-debugging-port="$CDP_PORT" \
  --remote-debugging-address=127.0.0.1 \
  --proxy-server=http://127.0.0.1:8899 \
  --ozone-platform=wayland \
  --enable-features=UseOzonePlatform \
  --use-gl=angle \
  --use-angle=swiftshader \
  --enable-unsafe-swiftshader \
  --disable-gpu-sandbox \
  --no-sandbox \
  --disable-dev-shm-usage \
  --window-size=1920,1080 \
  --start-maximized \
  --no-first-run \
  --no-default-browser-check \
  --disable-background-networking \
  --disable-sync \
  --disable-translate \
  --metrics-recording-only \
  --password-store=basic \
  about:blank
