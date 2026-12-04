require('dotenv').config();
const express = require('express');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const crypto = require('crypto');
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');

const app = express();

// Fail-fast env validation: refuse to boot with missing required config
const REQUIRED_ENV = ['STRIPE_SECRET_KEY', 'INTERNAL_API_TOKEN', 'STRIPE_WEBHOOK_SECRET'];
const missingEnv = REQUIRED_ENV.filter((k) => !process.env[k]);
if (missingEnv.length) {
  console.error(`FATAL: missing required env vars: ${missingEnv.join(', ')}`);
  process.exit(1);
}

// Timing-safe Bearer token comparison
const authenticate = (req, res, next) => {
  const token = (req.headers.authorization || '').split(' ')[1];
  if (!token || !process.env.INTERNAL_API_TOKEN) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const a = Buffer.from(token);
  const b = Buffer.from(process.env.INTERNAL_API_TOKEN);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
};

// Health endpoint for smoke-test and monitoring
app.get('/health', (req, res) => res.json({ ok: true, service: 'provisioning-api' }));

// --- Plan resolution for Stripe-driven provisioning ---------------------------
// Order: explicit price lookup_key, then the known SLU2 price -> plan map, then
// 'standard'. Slugs are lowercased with separators stripped, so a lookup_key
// like "Grand master" resolves to "grandmaster".
// Price IDs verified against the live Stripe catalog on 2026-12-04
// (see docs/STRIPE-PRICE-MAP.md). Update that map when prices change.
const PLAN_BY_PRICE = {
  'price_1UiUcJAKWhniBSYFzlu8HmHm': 'master',      // SEO Master Club Membership  $129.99
  'price_1UiUfXAKWhniBSYFv6eNr3Ax': 'grandmaster', // SEO Grand Master Club       $155.99
  'price_1UiUhcAKWhniBSYFvP2HYSAF': 'soke',        // SEO Soke Club               $184.49
};
function slugifyPlan(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}
function resolvePlan(price) {
  const byLookup = slugifyPlan(price && price.lookup_key);
  if (byLookup) return byLookup;
  if (price && price.id && PLAN_BY_PRICE[price.id]) return PLAN_BY_PRICE[price.id];
  return 'standard';
}
app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // Handle only known events; log-and-ignore everything else
  if (event.type === 'invoice.paid') {
    const customerId = event.data.object.customer;
    const price = event.data.object.lines?.data[0]?.price || {};
    const plan = resolvePlan(price);
    provisionAgent(customerId, plan);
  } else if (event.type === 'customer.subscription.deleted') {
    const customerId = event.data.object.customer;
    destroyAgent(customerId);
  } else {
    console.log(`Ignoring unhandled webhook event: ${event.type}`);
  }
  res.json({ received: true });
});

app.use(express.json());
app.use(authenticate);

app.post('/provision-agent', async (req, res) => {
  const { customerId, plan } = req.body;
  if (!customerId) return res.status(400).json({ error: 'customerId required' });
  const result = await provisionAgent(customerId, plan);
  res.json(result);
});

app.post('/destroy-agent', async (req, res) => {
  const { customerId } = req.body;
  if (!customerId) return res.status(400).json({ error: 'customerId required' });
  const result = await destroyAgent(customerId);
  res.json(result);
});

app.post('/agent/:id/config', (req, res) => {
  const { id } = req.params;
  if (!/^[\w-]+$/.test(id)) return res.status(400).json({ error: 'Invalid agent id' });
  const { soul, llmKey, channels } = req.body;
  const agentDir = path.join(__dirname, '..', 'volumes', id);
  if (!fs.existsSync(agentDir)) return res.status(404).json({ error: 'Agent not found' });
  try {
    if (soul) fs.writeFileSync(path.join(agentDir, 'SOUL.md'), soul);
    if (llmKey) {
      writeLlmKey(agentDir, llmKey);
    }
    if (channels) fs.writeFileSync(path.join(agentDir, 'channels.json'), JSON.stringify(channels, null, 2));
    exec(`docker restart openclaw-${id}`, (err) => {
      if (err) return res.status(500).json({ error: 'Failed to restart agent' });
      res.json({ success: true, message: 'Configuration updated and agent restarted' });
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update configuration', details: err.message });
  }
});

// Issue a OneRate LLM key for this agent and push it into the agent's env
// automatically (no client participation). Uses the OneRate admin API.
// Optional body: { label } - defaults to the agent id.
app.post('/agent/:id/issue-llm-key', async (req, res) => {
  const { id } = req.params;
  if (!/^[\w-]+$/.test(id)) return res.status(400).json({ error: 'Invalid agent id' });
  const agentDir = path.join(__dirname, '..', 'volumes', id);
  if (!fs.existsSync(agentDir)) return res.status(404).json({ error: 'Agent not found' });

  const adminUrl = process.env.ONERATE_ADMIN_URL; // e.g. http://127.0.0.1:8789/admin/keys
  const adminToken = process.env.ONERATE_ADMIN_TOKEN;
  if (!adminUrl || !adminToken) {
    return res.status(500).json({ error: 'OneRate admin API not configured (ONERATE_ADMIN_URL / ONERATE_ADMIN_TOKEN)' });
  }

  try {
    // Create a fresh OneRate key for this client via the admin API
    const label = req.body.label || `openclaw-${id}`;
    const createRes = await fetch(adminUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${adminToken}`
      },
      body: JSON.stringify({ label })
    });
    if (!createRes.ok) {
      const text = await createRes.text();
      return res.status(502).json({ error: 'OneRate key creation failed', details: text.slice(0, 500) });
    }
    const created = await createRes.json();
    // Expect the admin API to return { key: "..." } (adapt field name if needed)
    const newKey = created.key || created.api_key || created.token;
    if (!newKey) {
      return res.status(502).json({ error: 'OneRate response did not contain a key', response: created });
    }

    // Push the key into the agent's .env so its OpenClaw container picks it up
    writeLlmKey(agentDir, newKey);
    exec(`docker restart openclaw-${id}`, (err) => {
      if (err) console.error('Restart after key issue failed:', err.message);
    });
    res.json({ success: true, agentId: id, keyIssued: true, restarted: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to issue LLM key', details: err.message });
  }
});

// Helper: upsert LLM_KEY into the agent's .env
function writeLlmKey(agentDir, llmKey) {
  const envPath = path.join(agentDir, '.env');
  let envContent = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  envContent = envContent.replace(/^LLM_KEY=.*\n?/m, '');
  envContent += `\nLLM_KEY=${llmKey}\n`;
  fs.writeFileSync(envPath, envContent);
}

app.post('/agent/:id/oauth/callback', (req, res) => {
  const { id } = req.params;
  if (!/^[\w-]+$/.test(id)) return res.status(400).json({ error: 'Invalid agent id' });
  const { channel, accessToken, refreshToken } = req.body;
  const agentDir = path.join(__dirname, '..', 'volumes', id);
  const channelsPath = path.join(agentDir, 'channels.json');
  let channels = {};
  if (fs.existsSync(channelsPath)) {
    channels = JSON.parse(fs.readFileSync(channelsPath, 'utf8'));
  }
  channels[channel] = { accessToken, refreshToken, connectedAt: new Date().toISOString() };
  fs.writeFileSync(channelsPath, JSON.stringify(channels, null, 2));
  exec(`docker restart openclaw-${id}`);
  res.json({ success: true, channel });
});

async function provisionAgent(customerId, plan = 'standard') {
  const agentId = `agent-${customerId.slice(-8)}-${Date.now()}`;
  const volumePath = path.join(__dirname, '..', 'volumes', agentId);
  fs.mkdirSync(volumePath, { recursive: true });
  fs.writeFileSync(path.join(volumePath, 'SOUL.md'), `# Agent for ${customerId}\n\nDefault SLU2 subscriber agent.`);
  exec(`node ../docker/compose-generator.js ${agentId} ${plan}`, (err) => {
    if (err) console.error('Compose generation failed:', err);
  });
  // Fire-and-forget: auto-issue a OneRate key so the new agent is usable immediately
  if (process.env.ONERATE_ADMIN_URL && process.env.ONERATE_ADMIN_TOKEN) {
    setTimeout(() => {
      fetch(`http://127.0.0.1:${process.env.PORT || 3000}/agent/${agentId}/issue-llm-key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${process.env.INTERNAL_API_TOKEN}` },
        body: JSON.stringify({})
      }).catch((e) => console.error('Auto key issue failed:', e.message));
    }, 5000);
  }
  return { agentId, status: 'provisioning', volume: volumePath, plan };
}

async function destroyAgent(customerId) {
  const agentId = `agent-${customerId.slice(-8)}`;
  exec(`docker rm -f openclaw-${agentId}`, (err) => {
    if (err) console.error('Teardown failed:', err);
  });
  return { customerId, status: 'destroyed' };
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`SLU2 Provisioning API running on port ${PORT}`));
