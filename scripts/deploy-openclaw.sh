#!/bin/bash
set -e

echo "[SLU2-Deploy] Starting OpenClaw deployment..."

# Load environment
if [ -f .env ]; then
 export $(grep -v '^#' .env | xargs)
fi

# Build custom image
echo "[SLU2-Deploy] Building slu2/openclaw:latest..."
docker build -t slu2/openclaw:latest ./docker

# Start dashboard
echo "[SLU2-Deploy] Starting dashboard API..."
cd dashboard && npm install && node server.js &
DASH_PID=$!
echo $DASH_PID > ../dashboard.pid

# Start provisioning API
echo "[SLU2-Deploy] Starting provisioning API..."
cd ../api && npm install && node server.js &
API_PID=$!
echo $API_PID > ../api.pid

echo "[SLU2-Deploy] Deployment complete. Dashboard PID: $DASH_PID, API PID: $API_PID"
echo "[SLU2-Deploy] Use 'kill $(cat dashboard.pid) $(cat api.pid)' to stop services."
