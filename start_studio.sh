#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -d ".venv" ]; then
  echo "[1/3] Creating local .venv ..."
  python3 -m venv .venv
fi
PY=".venv/bin/python"
if ! "$PY" -c "import flask, PIL, numpy, cv2, psd_tools" >/dev/null 2>&1; then
  echo "[2/3] Installing requirements..."
  "$PY" -m pip install -r requirements.txt
fi
PORT="${LAYERCRAFT_PORT:-39590}"
echo "[3/3] Starting LayerCraft Studio on http://127.0.0.1:${PORT}/"
(sleep 2 && (open "http://127.0.0.1:${PORT}/" 2>/dev/null || xdg-open "http://127.0.0.1:${PORT}/" 2>/dev/null || true)) &
exec "$PY" server.py --host 127.0.0.1 --port "$PORT"
