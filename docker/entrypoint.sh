#!/bin/bash
set -e

echo "[SLU2-Agent] Starting onboarding..."
if [ ! -f /opt/openclaw/.onboarded ]; then
  node /opt/openclaw/extensions/slu2-agent/onboard.js
  touch /opt/openclaw/.onboarded
fi

echo "[SLU2-Agent] Launching OpenClaw..."
exec "$@"
