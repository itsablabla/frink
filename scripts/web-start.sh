#!/usr/bin/env bash
# Start Frink in web mode: real Electron main + renderer served to the browser.
set -euo pipefail
cd "$(dirname "$0")/.."

export FRINK_WEB=1
export FRINK_WEB_HOST="${FRINK_WEB_HOST:-0.0.0.0}"
export FRINK_WEB_PORT="${FRINK_WEB_PORT:-${PORT:-3000}}"
export ELECTRON_DISABLE_SANDBOX=1
export DISPLAY="${DISPLAY:-:99}"

DISPLAY_NUM="${DISPLAY#:}"
if [ ! -e "/tmp/.X11-unix/X${DISPLAY_NUM}" ]; then
  rm -f "/tmp/.X${DISPLAY_NUM}-lock"
  echo "[web-start] Xvfb :${DISPLAY_NUM}"
  Xvfb ":${DISPLAY_NUM}" -screen 0 1280x720x24 -nolisten tcp &
  for _ in $(seq 1 50); do
    [ -e "/tmp/.X11-unix/X${DISPLAY_NUM}" ] && break
    sleep 0.1
  done
fi

exec npx --no-install electron . --no-sandbox
