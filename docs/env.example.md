# SLU2 OpenClaw environment template

Copy to .env at the project root and fill in real values. NEVER commit the real .env.

- PORT=3000 (provisioning API)
- INTERNAL_API_TOKEN=change-me-internal-token (Bearer token for backend calls over Tailscale)
- STRIPE_SECRET_KEY=sk_live_or_test_change-me
- STRIPE_WEBHOOK_SECRET=whsec_change-me
- DASHBOARD_PORT=3001
- SLU2_RELAY_KEY=change-me-relay-key (injected into each new subscriber agent container)
- GHOSTCLI_API_KEY=change-me (One Rate / LLM gateway for agents)
