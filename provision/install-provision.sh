#!/bin/bash
# Install the SLU2 -> OpenClaw provisioning service on the OpenClaw host.
# Usage: bash install-provision.sh   (run as brewuser)
set -e
BASE="$HOME/.openclaw/slu2-provision"
TOKEN="$HOME/.openclaw/provision-token"
HERE="$(cd "$(dirname "$0")" && pwd)"

mkdir -p "$BASE/nodes"
chmod 700 "$BASE"

# 1. Provision token (generated once, never printed)
if [ ! -s "$TOKEN" ]; then
  head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$TOKEN"
  chmod 600 "$TOKEN"
  echo "[install] provision-token generated (not printed)"
else
  echo "[install] provision-token already present"
fi

# 2. Server file
install -m 700 "$HERE/server.js" "$BASE/server.js"
echo "[install] server.js installed"

# 3. systemd user unit
mkdir -p "$HOME/.config/systemd/user"
cp "$HERE/slu2-provision.service" "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now slu2-provision.service
sleep 1
systemctl --user --no-pager status slu2-provision.service 2>&1 | head -n 15 || true

# 4. Keep it running after logout (needs root; ignore failure and report)
if command -v loginctl >/dev/null 2>&1; then
  sudo -n loginctl enable-linger brewuser 2>/dev/null && echo "[install] linger enabled" || echo "[install] NOTE: linger not enabled (needs sudo); service runs while logged in"
fi

# 5. Health check
echo "[install] health:"
curl -s -m 5 "http://100.116.72.58:8787/health" || echo "(health check failed)"
echo
