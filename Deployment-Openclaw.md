# SLU2 <> OpenClaw Integration & Deployment Plan

## 1. Architecture Overview
- **SLU2 Client Dashboard**: Frontend interface for subscribers to manage their OpenClaw agent.
- **OpenClaw Server**: Dedicated Tailscale node (`100.116.72.58`, user `brewuser`) hosting member-specific Docker containers.
- **Communication**: SLU2 backend communicates with OpenClaw via Tailscale HTTP/REST API using Bearer token authentication.
- **LLM Relay**: Agents connect to the One Rate LLM relay for AI inference.

## 2. Core Components & Task Breakdown

### A. The SLU2 <> OpenClaw API
Endpoints to be built on the OpenClaw server (`/home/brewuser/provision-api/`):
- `POST /provision-agent`: Triggered by Stripe webhook. Creates container, generates one-time relay key.
- `POST /destroy-agent`: Triggered by subscription cancellation. Stops and removes container.
- `PUT /agent/{id}/soul`: Updates the agent's SOUL.md from the dashboard.
- `PUT /agent/{id}/llm-key`: Rotates or updates the One Rate LLM relay key.
- `POST /agent/{id}/channel-oauth`: Handles OAuth callbacks for Telegram, Slack, and WhatsApp connections.

### B. Custom OpenClaw System & Docker Template
- **Base Image**: Custom Dockerfile extending OpenClaw with SLU2-specific extensions.
- **Extensions**:
  - `slu2-onboarding`: Handles first-run setup and vault key injection.
  - `slu2-channel-adapters`: Manages Telegram/WhatsApp/Slack OAuth flows.
- **Compose Template**: Dynamic `docker-compose.yml` generation per member with mapped vault volumes and environment variables.

### C. SLU2 Dashboard API & Deployment Scripts
- **Webhook Handlers**: PHP/Python scripts on SLU2 backend to catch Stripe `customer.subscription.created/deleted` events.
- **Dashboard Backend**: API endpoints to fetch agent status, display one-time keys, and proxy settings updates to the OpenClaw server.
- **Deployment Script**: `deploy-openclaw.sh` to initialize the OpenClaw server environment, install Docker, and set up the provisioning API service.

### D. Stripe & Payment Integration
- **Stripe Webhooks**: Configure endpoints in Stripe Dashboard to point to SLU2 backend.
- **Price ID Mapping**: Map Stripe Product IDs to SLU2 subscription tiers (Pro, Max, Enterprise).
- **Teardown Logic**: Automated container destruction on refund/cancellation.

### E. Custom Chat Interface
- **Dashboard Chat UI**: Web-based chat interface in the SLU2 portal.
- **Backend Proxy**: WebSocket or SSE connection from the dashboard to the member's specific OpenClaw container for real-time messaging.

## 3. Development Phases
1. **Phase 1**: Server prep, Docker template creation, and basic provisioning API.
2. **Phase 2**: Stripe webhook integration and automated container lifecycle management.
3. **Phase 3**: Dashboard UI updates (Settings, Soul editor, Channel OAuth).
4. **Phase 4**: Chat interface integration and end-to-end testing.

## 4. GitHub Packaging & Deployment
- Repository will be initialized in this folder.
- All components (API, Docker templates, scripts, chat UI) will be committed here.
- Final deployment to GitHub will occur after all build phases are complete.
