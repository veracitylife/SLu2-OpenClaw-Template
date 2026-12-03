const express = require('express');
const http = require('http');
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const app = express();
app.use(express.json());

// Serve static chat UI
app.use('/chat', express.static(path.join(__dirname, '..', 'chat-ui')));

// Health endpoint for smoke-test and monitoring
app.get('/health', (req, res) => res.json({ ok: true, service: 'dashboard' }));

// Agent ids are constrained to word chars and dashes everywhere
const validId = (id) => /^[\w-]+$/.test(id);

// Get agent status
app.get('/api/agent/:id/status', (req, res) => {
  const { id } = req.params;
  if (!validId(id)) return res.status(400).json({ error: 'Invalid agent id' });
  try {
    const output = execSync(`docker inspect --format='{{.State.Status}}' openclaw-${id}`, { encoding: 'utf8' }).trim();
    res.json({ agentId: id, status: output });
  } catch (err) {
    res.status(404).json({ error: 'Agent not found or not running' });
  }
});

// Get agent relay key (masked)
app.get('/api/agent/:id/key', (req, res) => {
  const { id } = req.params;
  if (!validId(id)) return res.status(400).json({ error: 'Invalid agent id' });
  const keyPath = path.join(__dirname, '..', 'volumes', id, 'relay-key.json');
  if (!fs.existsSync(keyPath)) {
    return res.status(404).json({ error: 'No relay key registered' });
  }
  const data = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
  const masked = data.key ? `${data.key.slice(0, 8)}...${data.key.slice(-4)}` : null;
  res.json({ agentId: id, keyMasked: masked, createdAt: data.createdAt });
});

// List all agents
app.get('/api/agents', (req, res) => {
  try {
    const output = execSync("docker ps --filter 'label=com.slu2.agent-id' --format '{{.Names}}|{{.Status}}|{{.Label \"com.slu2.plan\"}}'", { encoding: 'utf8' }).trim();
    const agents = output.split('\n').filter(Boolean).map(line => {
      const [name, status, plan] = line.split('|');
      return { agentId: name.replace('openclaw-', ''), status, plan };
    });
    res.json(agents);
  } catch (err) {
    res.json([]);
  }
});

// --- WebSocket relay: chat UI <-> subscriber agent container ---
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// Simple in-memory registry of agent upstream connections.
// Each agent container exposes ws://openclaw-<id>:8788 (internal slu2-agents network).
const AGENT_WS_PORT = process.env.AGENT_WS_PORT || 8788;

function agentUrl(agentId) {
  return `ws://openclaw-${agentId}:${AGENT_WS_PORT}`;
}

wss.on('connection', (client, req) => {
  const match = req.url.match(/^\/ws\/([\w-]+)$/);
  if (!match) { client.close(4000, 'Bad path'); return; }
  const agentId = match[1];

  let upstream;
  try {
    const WebSocket = require('ws');
    upstream = new WebSocket(agentUrl(agentId));
  } catch (err) {
    client.close(1011, 'Upstream connect failed'); return;
  }

  upstream.on('open', () => console.log(`[ws-relay] ${agentId} upstream connected`));
  upstream.on('message', (data) => { if (client.readyState === 1) client.send(data.toString()); });
  upstream.on('error', (err) => {
    console.error(`[ws-relay] ${agentId} upstream error:`, err.message);
    if (client.readyState === 1) client.send(JSON.stringify({ role: 'agent', content: 'Agent unreachable. Is the container running?' }));
  });
  upstream.on('close', () => { if (client.readyState === 1) client.close(); });

  client.on('message', (data) => { if (upstream.readyState === 1) upstream.send(data.toString()); });
  client.on('close', () => upstream.close());
  client.on('error', () => upstream.close());
});

const PORT = process.env.DASHBOARD_PORT || 3001;
server.listen(PORT, () => console.log(`SLU2 Dashboard API + WS relay running on port ${PORT}`));
