#!/bin/bash
# Install the SLU2 protected user dashboard on the OpenClaw host.
# Usage: bash install-dashboard.sh   (run as brewuser)
set -e
BASE="$HOME/.openclaw/slu2-dashboard"
HERE="$(cd "$(dirname "$0")" && pwd)"

mkdir -p "$BASE"
chmod 700 "$BASE"

# 1. Server + static UI
install -m 700 "$HERE/server.js" "$BASE/server.js"
rm -rf "$BASE/public"
cp -a "$HERE/public" "$BASE/public"
chmod -R go-rwx "$BASE/public"

# 2. Dependencies
cp "$HERE/package.json" "$BASE/package.json"
[ -f "$HERE/package-lock.json" ] && cp "$HERE/package-lock.json" "$BASE/package-lock.json"
(cd "$BASE" && npm install --omit=dev --no-audit --no-fund >/dev/null 2>&1) && echo "[install] dependencies installed"

# 3. systemd user unit
mkdir -p "$HOME/.config/systemd/user"
cp "$HERE/slu2-dashboard.service" "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now slu2-dashboard.service
sleep 1
systemctl --user --no-pager status slu2-dashboard.service 2>&1 | head -n 15 || true

# 4. Report where the operator password lives (value never printed)
if [ -s "$BASE/password" ]; then
  echo "[install] operator password file: $BASE/password (read it to sign in)"
else
  echo "[install] operator password will be generated on first start at $BASE/password"
fi

# 5. Health check
echo "[install] health:"
curl -s -m 5 "http://100.116.72.58:8790/health" || echo "(health check failed)"
echo
