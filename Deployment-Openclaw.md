# SLU2 <> OpenClaw Integration Deployment Plan

## Architecture Overview
This project integrates the SLU2 subscriber dashboard with OpenClaw agent containers. Each SLU2 subscriber gets a dedicated OpenClaw Docker container with custom extensions for channel adapters (Telegram, Slack), relay key management, and SOUL.md configuration.

## Components
1. **Provisioning API (`api/`)**: Node.js/Express service handling agent creation, destruction, and configuration updates. Authenticates via Bearer token over Tailscale.
2. **Custom OpenClaw Extension (`docker/extensions/slu2-agent/`)**: Injected into the OpenClaw base image to handle onboarding, channel OAuth, and relay key rotation.
3. **Docker Template (`docker/`)**: Dockerfile and compose generator to spin up per-member containers with mapped volumes and network isolation.
4. **Dashboard Backend (`dashboard/`)**: Serves the SLU2 portal UI and proxies WebSocket/SSE connections to the member's container.
5. **Stripe Integration**: Webhook handlers in the API to listen for `invoice.paid`, `customer.subscription.deleted`, and trigger automated container teardown or provisioning.
6. **Chat UI (`chat-ui/`)**: Lightweight web interface embedded in the SLU2 portal, connecting to the member's OpenClaw WebSocket endpoint.

## Deployment Flow
1. Stripe webhook triggers provisioning API.
2. API generates unique `AGENT_ID` and calls Docker compose generator.
3. Container starts, runs `slu2-agent` onboarding script, and registers relay keys.
4. Dashboard updates subscriber status and exposes chat UI endpoint.

## Security & Networking
- All internal API traffic authenticated via Bearer token over Tailscale.
- Member containers isolated on a dedicated Docker network with no direct public ingress.
- Relay keys stored in OpenClaw vault, never exposed to the dashboard backend.
- Stripe webhook signatures verified before any provisioning action.