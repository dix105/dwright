#!/usr/bin/env bash
set -euo pipefail
export XDG_RUNTIME_DIR=/run/user/0
export WAYLAND_DISPLAY=wayland-1
# wayvnc on 5901, localhost only — do NOT use 5900
exec wayvnc --log-level=info 127.0.0.1 5901
