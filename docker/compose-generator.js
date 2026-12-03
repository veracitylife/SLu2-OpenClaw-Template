const fs = require('fs');
const path = require('path');

const agentId = process.argv[2];
const plan = process.argv[3] || 'standard';

if (!agentId) {
  console.error('Usage: node compose-generator.js <agentId> [plan]');
  process.exit(1);
}

const compose = {
  version: '3.8',
  services: {
    [agentId]: {
      image: 'slu2/openclaw:latest',
      container_name: `openclaw-${agentId}`,
      restart: 'unless-stopped',
      environment: [
        `AGENT_ID=${agentId}`,
        `PLAN=${plan}`,
        'SLU2_RELAY_KEY=${SLU2_RELAY_KEY}'
      ],
      volumes: [
        `./volumes/${agentId}:/opt/openclaw/data`,
        './extensions/slu2-agent:/opt/openclaw/extensions/slu2-agent:ro'
      ],
      networks: ['slu2-agents'],
      labels: {
        'com.slu2.agent-id': agentId,
        'com.slu2.plan': plan
      }
    }
  },
  networks: {
    'slu2-agents': {
      driver: 'bridge'
    }
  }
};

const outPath = path.join(__dirname, '..', 'volumes', agentId, 'docker-compose.yml');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(compose, null, 2));
console.log(`Compose file generated: ${outPath}`);
