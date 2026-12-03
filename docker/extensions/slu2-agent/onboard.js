const fs = require('fs');
const path = require('path');

console.log('[SLU2-Agent] Running onboarding...');

// Register relay key from environment
const relayKey = process.env.SLU2_RELAY_KEY;
if (relayKey) {
  const vaultPath = '/opt/openclaw/vault/relay-key.json';
  fs.writeFileSync(vaultPath, JSON.stringify({ key: relayKey, createdAt: new Date().toISOString() }));
  console.log('[SLU2-Agent] Relay key registered.');
} else {
  console.log('[SLU2-Agent] No relay key provided, skipping registration.');
}

// Initialize default channels config if missing
const channelsPath = '/opt/openclaw/channels.json';
if (!fs.existsSync(channelsPath)) {
  fs.writeFileSync(channelsPath, JSON.stringify({}, null, 2));
  console.log('[SLU2-Agent] Default channels.json created.');
}

console.log('[SLU2-Agent] Onboarding complete.');
