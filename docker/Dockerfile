# SLU2 custom OpenClaw base image.
#
# Built once, pushed to GHCR (ghcr.io/veracitylife/slu2-openclaw) and pulled
# by the SLU2 provisioning service. Per-client uniqueness (SOUL.md, gateway
# token, provider keys, channel accounts) is applied at container start by the
# onboarding entrypoint, not by rebuilding this image for every client.
#
# Build:  docker build -t ghcr.io/veracitylife/slu2-openclaw:latest ./docker
# Push:   docker push ghcr.io/veracitylife/slu2-openclaw:latest
FROM ghcr.io/openclaw/openclaw:latest

USER root

# --- Channel plugins the SLU2 plans expose --------------------------------
# Telegram ships with OpenClaw. Slack and WhatsApp do not, and installing them
# on first start would need network on the tenant's box. Install them at build
# time into a staging home; the entrypoint copies them into the tenant state
# directory and onboarding enables them in config.
ENV OPENCLAW_HOME=/opt/slu2-stage
ENV HOME=/opt/slu2-stage
RUN mkdir -p /opt/slu2-stage \
 && openclaw plugins install @openclaw/slack --accept-capabilities --force \
 && openclaw plugins install @openclaw/whatsapp --accept-capabilities --force \
 && mkdir -p /opt/slu2-plugins \
 && cp -a /opt/slu2-stage/.openclaw/extensions /opt/slu2-plugins/extensions \
 && rm -rf /opt/slu2-stage
ENV OPENCLAW_HOME=/home/node
ENV HOME=/home/node

# --- SLU2 onboarding layer ------------------------------------------------
COPY extensions/slu2-agent /opt/slu2-agent
COPY entrypoint.sh /usr/local/bin/slu2-entrypoint.sh
RUN chmod +x /opt/slu2-agent/onboard.js /usr/local/bin/slu2-entrypoint.sh \
 && chown -R node:node /opt/slu2-agent /opt/slu2-plugins

USER node
WORKDIR /app

# tini stays the entrypoint (same as the base image); the SLU2 wrapper becomes
# the default command so onboarding runs before the gateway starts.
ENTRYPOINT ["tini", "-s", "--"]
CMD ["/usr/local/bin/slu2-entrypoint.sh"]
