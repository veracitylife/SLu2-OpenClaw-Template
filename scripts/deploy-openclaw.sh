#!/bin/bash
set -e

echo "[SLU2-Deploy] Starting OpenClaw deployment..."

# Load environment
if [ -f .env ]; then
  export $(grep -v '^#' .env | grep -v '^$' | xargs)
fi

# Fail-fast: verify required env vars before anything starts
for VAR in STRIPE_SECRET_KEY INTERNAL_API_TOKEN STRIPE_WEBHOOK_SECRET; do
  if [ -z "${!VAR}" ]; then
    echo "[SLU2-Deploy] FATAL: $VAR is not set. Copy env.example to .env and fill it in."
    exit 1
  fi
done

# Build custom image
echo "[SLU2-Deploy] Building slu2/openclaw:latest..."
docker build -t slu2/openclaw:latest ./docker

# Install dependencies (fresh boxes fail at boot without this)
echo "[SLU2-Deploy] Installing API and dashboard dependencies..."
(cd api && npm install)
(cd dashboard && npm install)

# Start dashboard
echo "[SLU2-Deploy] Starting dashboard API..."
(cd dashboard && node server.js & echo $! > ../dashboard.pid)

# Start provisioning API
echo "[SLU2-Deploy] Starting provisioning API..."
(cd api && node server.js & echo $! > ../api.pid)

# Wait briefly for both to come up
echo "[SLU2-Deploy] Waiting for services to boot..."
sleep 3

# Mandatory smoke-test gate: a broken deploy never goes live silently
if [ -f scripts/smoke-test.sh ]; then
  echo "[SLU2-Deploy] Running smoke-test gate..."
  if bash scripts/smoke-test.sh; then
    echo "[SLU2-Deploy] Smoke test PASSED. Deployment is live."
  else
    echo "[SLU2-Deploy] Smoke test FAILED. Rolling back..."
    [ -f dashboard.pid ] && kill $(cat dashboard.pid) 2>/dev/null || true
    [ -f api.pid ] && kill $(cat api.pid) 2>/dev/null || true
    exit 1
  fi
else
  echo "[SLU2-Deploy] WARNING: smoke-test.sh not found, skipping gate."
fi

echo "[SLU2-Deploy] Deployment complete. Use 'kill $(cat dashboard.pid) $(cat api.pid)' to stop services."
