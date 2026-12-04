#!/bin/bash
# Build the SLU2 custom OpenClaw image and push it to GHCR.
#
# Normally GitHub Actions does this on push to main (see
# .github/workflows/build-image.yml). Run this by hand when you want to build
# and push from a machine that already has the OpenClaw base image cached.
#
# Usage:  bash scripts/deploy-image.sh [tag]
# Needs:  docker, and `docker login ghcr.io` (or GHCR_TOKEN in the env).
set -e

TAG="${1:-latest}"
IMAGE="ghcr.io/veracitylife/slu2-openclaw:${TAG}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"

echo "[deploy-image] building $IMAGE"
docker build -t "$IMAGE" "$HERE/docker"

if [ -n "$GHCR_TOKEN" ]; then
  echo "$GHCR_TOKEN" | docker login ghcr.io -u veracitylife --password-stdin
fi

echo "[deploy-image] pushing $IMAGE"
docker push "$IMAGE"

echo "[deploy-image] done"
docker image inspect "$IMAGE" --format 'digest: {{index .RepoDigests 0}}'
