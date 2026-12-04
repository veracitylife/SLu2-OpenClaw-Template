#!/bin/sh
# SLU2 agent entrypoint.
#
# 1. Seed the channel plugins baked into the image (Slack, WhatsApp) so the
#    tenant's first start needs no network.
# 2. Run onboarding once per tenant volume to apply that tenant's unique
#    properties (SOUL.md, gateway identity, channels).
# 3. Exec the OpenClaw gateway.
set -e

STATE_DIR="${OPENCLAW_STATE_DIR:-${OPENCLAW_HOME:-/home/node}/.openclaw}"

# 1. Channel plugins baked into the image.
if [ -d /opt/slu2-plugins/npm/projects ]; then
  mkdir -p "$STATE_DIR/npm/projects"
  for p in /opt/slu2-plugins/npm/projects/*; do
    [ -e "$p" ] || continue
    name="$(basename "$p")"
    if [ ! -e "$STATE_DIR/npm/projects/$name" ]; then
      cp -a "$p" "$STATE_DIR/npm/projects/$name" 2>/dev/null || true
    fi
  done
fi

# 2. Onboarding, once per tenant volume.
if [ ! -f "$STATE_DIR/.onboarded" ]; then
  echo "[slu2-agent] running onboarding..."
  node /opt/slu2-agent/onboard.js || echo "[slu2-agent] onboarding failed; continuing"
  touch "$STATE_DIR/.onboarded" 2>/dev/null || true
fi

# 3. Gateway. If the caller passed a command, honour it.
if [ "$#" -gt 0 ]; then
  exec "$@"
fi

exec openclaw gateway run \
  --bind "${OPENCLAW_BIND:-lan}" \
  --tailscale off \
  --port "${OPENCLAW_GATEWAY_PORT:-18789}"
