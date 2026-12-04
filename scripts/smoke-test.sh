#!/bin/bash
# End-to-end smoke test for the SLU2 <-> OpenClaw services.
#
#   bash scripts/smoke-test.sh
#
# Runs on the OpenClaw host as brewuser. Provisions a throwaway agent from the
# GHCR image, exercises the management routes, then destroys it.
set -e

PROV="${PROVISION_URL:-http://100.116.72.58:8787}"
DASH="${DASHBOARD_URL:-http://100.116.72.58:8790}"
TOKEN_FILE="${PROVISION_TOKEN_FILE:-$HOME/.openclaw/provision-token}"
TOKEN="$(cat "$TOKEN_FILE" 2>/dev/null || true)"
TEST_CID="cus_smoketest_$$"

fail() { echo "FAIL: $1"; exit 1; }
ok() { echo "OK: $1"; }

[ -n "$TOKEN" ] || fail "provision token missing at $TOKEN_FILE"

# 1. Health of both services
curl -sf "$PROV/health" | grep -q '"ok":true' || fail "provision /health not healthy at $PROV"
ok "provision /health healthy"
curl -sf "$DASH/health" | grep -q '"ok":true' || fail "dashboard /health not healthy at $DASH"
ok "dashboard /health healthy"

# 2. Auth is enforced (401 without a token)
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$PROV/provision-agent" -H 'Content-Type: application/json' -d '{"customerId":"x"}')
[ "$CODE" = "401" ] || fail "provision-agent accepted an unauthenticated call (got $CODE)"
ok "auth enforced (401 without Bearer token)"

# 3. Dashboard rejects a bad password
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$DASH/login" -H 'Content-Type: application/json' -d '{"password":"definitely-wrong"}')
[ "$CODE" = "401" ] || fail "dashboard login accepted a wrong password (got $CODE)"
ok "dashboard login rejects bad password"

# 4. Provision a test agent (pulls the GHCR image, starts the container)
echo "...provisioning test agent $TEST_CID (this pulls the image and may take a minute)"
RESULT=$(curl -s -X POST "$PROV/provision-agent" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d "{\"customerId\":\"$TEST_CID\",\"plan\":\"standard\"}")
echo "    $RESULT"
AGENT_ID=$(echo "$RESULT" | grep -o '"agentId":"[^"]*"' | cut -d'"' -f4)
[ -n "$AGENT_ID" ] || fail "no agentId returned"
echo "$RESULT" | grep -q '"status":"running"' || fail "agent did not reach running state"
ok "provisioned $AGENT_ID and it is running"

# 5. Status route
STATUS=$(curl -s "$PROV/agent/$AGENT_ID" -H "Authorization: Bearer $TOKEN")
echo "$STATUS" | grep -q '"agentId"' || fail "status route did not return the agent"
ok "status route: $(echo "$STATUS" | head -c 200)"

# 6. SOUL.md round trip
curl -s -X POST "$PROV/agent/$AGENT_ID/soul" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"soul":"# Smoke Test Agent\n\nTest personality.\n","reload":false}' | grep -q '"updated":true' || fail "soul set failed"
curl -s "$PROV/agent/$AGENT_ID/soul" -H "Authorization: Bearer $TOKEN" | grep -q 'Test personality' || fail "soul read back failed"
ok "SOUL.md round trip"

# 7. Channels listing
curl -s "$PROV/agent/$AGENT_ID/channels" -H "Authorization: Bearer $TOKEN" | grep -q '"channels"' || fail "channels route failed"
ok "channels route"

# 8. Chat turn (agent answers; may fail if no model key is configured)
CHAT=$(curl -s -m 260 -X POST "$PROV/agent/$AGENT_ID/chat" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"message":"Reply with the single word: pong"}')
if echo "$CHAT" | grep -q '"choices"'; then ok "chat turn returned a reply"; else echo "WARN: chat turn did not return a reply (model key may be unset): $(echo "$CHAT" | head -c 300)"; fi

# 9. Cleanup
curl -s -X POST "$PROV/destroy-agent" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d "{\"customerId\":\"$TEST_CID\"}" >/dev/null || true
ok "cleanup done (destroyed $AGENT_ID)"

echo "SMOKE TEST PASSED"
