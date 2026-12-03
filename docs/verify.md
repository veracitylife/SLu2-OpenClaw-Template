# Verification checklist for the SLU2 OpenClaw template

Run these after deployment to confirm the build works end to end.

## 1. Services up

curl -s http://127.0.0.1:3000/ -o /dev/null -w '%{http_code}\n'   # provisioning API (404/401 responses are fine, it means it is listening)
curl -s http://127.0.0.1:3001/api/agents                          # dashboard API, should return [] on a fresh install

## 2. Authenticated provision (Bearer token over Tailscale)

curl -s -X POST http://127.0.0.1:3000/provision-agent \
  -H "Authorization: Bearer <INTERNAL_API_TOKEN>" \
  -H 'Content-Type: application/json' \
  -d '{"customerId":"cus_test1234","plan":"standard"}'

Expected: {"agentId":"...","status":"provisioning","plan":"standard"} and a compose file written under volumes/<agentId>/.

## 3. Agent container

node docker/compose-generator.js <agentId> standard
docker compose -f volumes/<agentId>/docker-compose.yml up -d
docker ps --filter 'label=com.slu2.agent-id'

## 4. Onboarding inside the container

docker exec openclaw-<agentId> ls /opt/openclaw/vault/relay-key.json
docker exec openclaw-<agentId> cat /opt/openclaw/channels.json

## 5. Chat UI

Open http://127.0.0.1:3001/chat?agent=<agentId> and confirm the status line reaches the agent WebSocket.

## 6. Stripe webhook (test mode)

stripe trigger invoice.paid   # confirm it creates an agent
curl -s -X POST http://127.0.0.1:3000/destroy-agent -H "Authorization: Bearer <INTERNAL_API_TOKEN>" -H 'Content-Type: application/json' -d '{"customerId":"cus_test1234"}'
