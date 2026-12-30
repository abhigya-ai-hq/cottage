#!/usr/bin/env bash
# Native M1 development entry.
#
# `tauri dev` runs `beforeDevCommand` from this directory. If another checkout
# already owns port 5173, Tauri would attach the window to that stale app — the
# exact failure that shows "Native M1 sign-in is not supported" from an old
# build. Refuse instead of attaching to the wrong server.
set -euo pipefail

cd "$(dirname "$0")/.."

if lsof -nP -iTCP:5173 -sTCP:LISTEN >/dev/null 2>&1; then
  pid="$(lsof -tiTCP:5173 -sTCP:LISTEN | head -1)"
  echo "Port 5173 is already in use (pid $pid)." >&2
  echo "Stop that Vite server first; do not let Tauri attach to another checkout." >&2
  exit 1
fi

export VITE_M1_ENABLED=true
export VITE_APP_ORIGIN="${VITE_APP_ORIGIN:-http://localhost:5173}"
export VITE_AUTH_DEV_TARGET="${VITE_AUTH_DEV_TARGET:-http://127.0.0.1:3002}"
export VITE_PROXY_URL="${VITE_PROXY_URL:-http://localhost:8081/}"
export VITE_PROXY_URLS="${VITE_PROXY_URLS:-http://localhost:5173/envelope}"
export VITE_RELAY_WS_URLS="${VITE_RELAY_WS_URLS:-ws://127.0.0.1:4400/}"
export VITE_RELAY_HTTP_URLS="${VITE_RELAY_HTTP_URLS:-http://localhost:5173/relay}"

# Rust accepts this origin only in a debug build with this flag set. It must
# match VITE_AUTH_DEV_TARGET; the default local auth is exposed on 3002.
export COTTAGE_M1_DEV_AUTH=1
export COTTAGE_M1_DEV_AUTH_ORIGIN="${COTTAGE_M1_DEV_AUTH_ORIGIN:-$VITE_AUTH_DEV_TARGET}"

exec bunx tauri dev "$@"
