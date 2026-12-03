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
    const plan = event.data.object.lines?.data[0]?.price?.lookup_key || 'standard';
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
      const envPath = path.join(agentDir, '.env');
      let envContent = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
      envContent = envContent.replace(/^LLM_KEY=.*\n?/m, '');
      envContent += `\nLLM_KEY=${llmKey}\n`;
      fs.writeFileSync(envPath, envContent);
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
