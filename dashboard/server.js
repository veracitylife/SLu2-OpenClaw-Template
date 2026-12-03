const express = require('express');
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

// Serve static chat UI
app.use('/chat', express.static(path.join(__dirname, '..', 'chat-ui')));

// Get agent status
app.get('/api/agent/:id/status', (req, res) => {
  const { id } = req.params;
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

const PORT = process.env.DASHBOARD_PORT || 3001;
app.listen(PORT, () => console.log(`SLU2 Dashboard API running on port ${PORT}`));
