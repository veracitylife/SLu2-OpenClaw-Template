# SLU2 OpenClaw Template

SLU2 subscriber-to-OpenClaw integration: each SLU2 subscriber gets a dedicated OpenClaw Docker container.

## Components

- `api/` - Provisioning API (Express). Stripe webhooks (invoice.paid, customer.subscription.deleted), provision/destroy endpoints, agent config updates. Auth: Bearer token over Tailscale.
- `dashboard/` - Dashboard API (port 3001). Agent status, masked relay keys, agent list, AND the WebSocket relay the chat UI uses at /ws/<agentId> (proxies to the agent container's internal ws port, default 8788).
- `docker/` - Dockerfile + entrypoint.sh (runs slu2-agent onboarding once) + compose-generator.js (per-agent compose on the slu2-agents bridge network).
- `docker/extensions/slu2-agent/` - Onboarding script: registers relay key to vault, creates channels.json.
- `chat-ui/` - WebSocket chat page served at /chat?agent=<id>.
- `scripts/deploy-openclaw.sh` - Builds image and starts both APIs.
- `scripts/smoke-test.sh` - End-to-end smoke test: services up, auth enforced (401 without token), test provision, compose file check, cleanup.

## Setup

1. Copy `env.example` to `.env` at the root and fill in real values (Stripe keys, internal token, relay key). Never commit `.env` (see `.gitignore`).
2. Run `bash scripts/deploy-openclaw.sh`.
3. Run `bash scripts/smoke-test.sh` to verify the deployment.
4. Point Stripe webhooks at `https://<host>/webhooks/stripe` (signature-verified).

## Security

- Internal API traffic only over Tailscale with Bearer token.
- Agent containers isolated on the slu2-agents Docker network; no direct public ingress.
- Relay keys live in the OpenClaw vault, never exposed by the dashboard (masked only).
- Stripe webhook signatures verified before any provisioning action.
