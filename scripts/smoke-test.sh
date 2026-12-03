#!/bin/bash
# Smoke test for the SLU2 OpenClaw template.
# Usage: bash scripts/smoke-test.sh   (requires .env with INTERNAL_API_TOKEN)
set -e

if [ -f .env ]; then
  export $(grep -v '^#' .env | grep -v '^$' | xargs)
fi

API="http://127.0.0.1:${PORT:-3000}"
DASH="http://127.0.0.1:${DASHBOARD_PORT:-3001}"
TOKEN="${INTERNAL_API_TOKEN:?INTERNAL_API_TOKEN not set}"

fail() { echo "FAIL: $1"; exit 1; }

# 1. Health endpoints (explicit, not just any HTTP response)
curl -sf "$API/health" | grep -q '"ok":true' || fail "provisioning API /health not healthy at $API"
curl -sf "$DASH/health" | grep -q '"ok":true' || fail "dashboard /health not healthy at $DASH"
echo "OK: both /health endpoints healthy"

# 2. Dashboard agent list (fresh install returns [])
AGENTS=$(curl -s "$DASH/api/agents")
echo "OK: /api/agents -> $AGENTS"

# 3. Unauthenticated request must be rejected with 401
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/provision-agent" -H 'Content-Type: application/json' -d '{"customerId":"cus_smoketest"}')
[ "$CODE" = "401" ] || fail "provision-agent accepted an unauthenticated call (got $CODE)"
echo "OK: auth enforced (401 without Bearer token)"

# 4. Authenticated provision of a test agent
RESULT=$(curl -s -X POST "$API/provision-agent" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"customerId":"cus_smoketest","plan":"standard"}')
echo "OK: provision-agent -> $RESULT"
AGENT_ID=$(echo "$RESULT" | grep -o '"agentId":"[^"]*"' | cut -d'"' -f4)
if [ -z "$AGENT_ID" ]; then fail "no agentId returned"; fi

# 5. Compose file generated
[ -f "volumes/$AGENT_ID/docker-compose.yml" ] || fail "compose file missing for $AGENT_ID"
echo "OK: compose file generated at volumes/$AGENT_ID/docker-compose.yml"

# 6. Cleanup: destroy the test agent
curl -s -X POST "$API/destroy-agent" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"customerId":"cus_smoketest"}' >/dev/null || true
echo "OK: cleanup done"

echo "SMOKE TEST PASSED"
