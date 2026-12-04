#!/bin/bash
# Deploy the SLU2 <-> OpenClaw services on the OpenClaw host (brewuser).
#
# Installs both systemd user services and then runs the smoke test:
#   - slu2-provision  (node API, 100.116.72.58:8787)
#   - slu2-dashboard  (protected UI, 100.116.72.58:8790)
#
# The custom OpenClaw image is built and pushed to GHCR by GitHub Actions
# (.github/workflows/build-image.yml) and pulled by the provisioning service.
# Nothing here builds the image.
#
# Usage: bash scripts/deploy-openclaw.sh
set -e
HERE="$(cd "$(dirname "$0")/.." && pwd)"

echo "[SLU2-Deploy] Installing provisioning service..."
bash "$HERE/provision/install-provision.sh"

echo "[SLU2-Deploy] Installing protected dashboard..."
bash "$HERE/dashboard/install-dashboard.sh"

echo "[SLU2-Deploy] Running smoke test..."
bash "$HERE/scripts/smoke-test.sh"

echo "[SLU2-Deploy] Complete."
echo "  Provision API : http://100.116.72.58:8787"
echo "  Dashboard     : http://100.116.72.58:8790"
