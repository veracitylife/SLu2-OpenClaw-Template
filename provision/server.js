#!/usr/bin/env node
'use strict';
// SLU2 -> OpenClaw provisioning and management service.
// Runs on the OpenClaw host (brewuser@100.116.72.58), bound to the Tailscale
// IP only. Auth: Bearer token from ~/.openclaw/provision-token (never logged).
// Dependency-free: Node built-ins only.
//
// Endpoints
//   GET  /health
//   GET  /agents
//   GET  /agent/:id                    live status + image digest + gateway url
//   POST /provision-agent              { customerId, plan, soul?, model?, channels?, rebuild? }
//   POST /destroy-agent                { customerId }
//   POST /agent/:id/soul               { soul }            set SOUL.md
//   GET  /agent/:id/soul                                   read SOUL.md
//   POST /agent/:id/tokens             { rotate: 'gateway'|'relay'|'both' }
//   POST /agent/:id/gateway            { port?, bind?, model?, fallbacks?, publicUrl? }
//   POST /agent/:id/channels/:kind     { token, account?, name?, ... }  connect telegram|slack|whatsapp
//   GET  /agent/:id/channels                               list connected channels
//   POST /agent/:id/channels/:kind/remove                  disconnect a channel
//   POST /agent/:id/config             { soul?, llmKey?, channels? }  (legacy bulk form)
//   POST /agent/:id/reload             restart the container
//   POST /agent/:id/build              bake this client's SOUL.md into a per-client image
//   POST /agent/:id/chat               { messages, sessionKey }   one agent turn
//
// 2026-12-04 (Hephaestus): image is pulled from GHCR (the custom SLU2 base),
// per-client uniqueness is applied at container start by the image entrypoint
// and live through the routes above.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const HOME = process.env.HOME || '/home/brewuser';
const TOKEN_FILE = process.env.PROVISION_TOKEN_FILE || path.join(HOME, '.openclaw', 'provision-token');
const BASE_DIR = process.env.PROVISION_BASE || path.join(HOME, '.openclaw', 'slu2-provision');
const NODES_DIR = path.join(BASE_DIR, 'nodes');
const TEMPLATE_FILE = process.env.PROVISION_TEMPLATE || path.join(BASE_DIR, 'template-openclaw.json');
const LOG_FILE = path.join(BASE_DIR, 'slu2-provision.log');
const PORT = parseInt(process.env.PORT || '8787', 10);
const BIND = process.env.BIND || '100.116.72.58';
const IMAGE = process.env.OPENCLAW_IMAGE || 'ghcr.io/veracitylife/slu2-openclaw:latest';
const NETWORK = process.env.OPENCLAW_NETWORK || 'slu2-agents';
const GATEWAY_PORT = process.env.OPENCLAW_GATEWAY_PORT || '18789';
const MODEL_PRIMARY = process.env.MODEL_PRIMARY || 'openrouter/qwen/qwen3-coder:free';
const GHCR_USER = process.env.GHCR_USER || 'veracitylife';
const GHCR_TOKEN_FILE = process.env.GHCR_TOKEN_FILE || path.join(HOME, '.openclaw', 'vault', 'ghcr-read-token');

const token = fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, 'utf8').trim() : '';
if (!token) { console.error('FATAL: provision token missing at ' + TOKEN_FILE); process.exit(1); }
fs.mkdirSync(NODES_DIR, { recursive: true });

function log(msg) {
  const line = new Date().toISOString() + ' ' + msg + '\n';
  try { fs.appendFileSync(LOG_FILE, line); } catch (e) { /* ignore */ }
  process.stdout.write(line);
}

function run(cmd, args, opts) {
  return new Promise((resolve) => {
    execFile(cmd, args, Object.assign({ timeout: 600000, maxBuffer: 32 * 1024 * 1024 }, opts || {}),
      (err, stdout, stderr) => resolve({
        ok: !err,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? String(err.message) : ''
      }));
  });
}

const safeId = (s) => typeof s === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(s);
const agentName = (id) => 'openclaw-' + id;
const slug = (customerId) => {
  const s = String(customerId || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 40);
  return s.indexOf('slu2-') === 0 ? s : 'slu2-' + s;
};

function authOk(req) {
  const hdr = req.headers['authorization'] || '';
  const got = hdr.indexOf('Bearer ') === 0 ? hdr.slice(7) : '';
  if (!got) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 4e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { resolve(null); } });
  });
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

const nodeDir = (agentId) => path.join(NODES_DIR, agentId);
const stateDir = (agentId) => path.join(nodeDir(agentId), '.openclaw');
const configPath = (agentId) => path.join(stateDir(agentId), 'openclaw.json');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2));
}

function deepMerge(base, patch) {
  if (patch === null) return null;
  if (Array.isArray(patch)) return patch.slice();
  if (typeof patch !== 'object') return patch;
  const out = (base && typeof base === 'object' && !Array.isArray(base)) ? Object.assign({}, base) : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) { delete out[k]; continue; }
    out[k] = deepMerge(out[k], v);
  }
  return out;
}

function upsertEnv(file, key, value) {
  let content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const re = new RegExp('^' + key + '=.*$', 'm');
  content = re.test(content)
    ? content.replace(re, key + '=' + value)
    : content + (content === '' || content.endsWith('\n') ? '' : '\n') + key + '=' + value + '\n';
  fs.writeFileSync(file, content);
}

function loadTemplate() {
  try { return JSON.parse(fs.readFileSync(TEMPLATE_FILE, 'utf8')); } catch (e) { return null; }
}

/* ------------------------------------------------------------ config writing */

// Provider keys the platform already uses, minus anything that needs a vault
// secret provider we do not ship into a tenant container.
function safeProviders(tpl) {
  const providers = Object.assign({}, (tpl && tpl.models && tpl.models.providers) || {});
  for (const k of Object.keys(providers)) {
    const v = providers[k];
    if (v && v.apiKey && typeof v.apiKey === 'object') delete providers[k];
  }
  return providers;
}

function writeOpenClawConfig(agentId, gwToken, opts) {
  const tpl = loadTemplate() || {};
  const o = opts || {};
  const agents = JSON.parse(JSON.stringify(tpl.agents || {}));
  agents.defaults = agents.defaults || {};
  agents.defaults.model = {
    primary: o.model || MODEL_PRIMARY,
    fallbacks: o.fallbacks || ['openrouter/meta-llama/llama-3.3-70b-instruct:free', 'ollama/qwen3-coder-next']
  };
  const cfg = {
    gateway: {
      port: parseInt(o.port || GATEWAY_PORT, 10),
      mode: 'local',
      bind: o.bind || 'lan',
      auth: { mode: 'token', token: gwToken }
    },
    auth: tpl.auth || {},
    agents: agents,
    models: Object.assign({}, tpl.models || {}, { providers: safeProviders(tpl) }),
    memory: tpl.memory || { citations: 'auto' }
  };
  writeJson(configPath(agentId), cfg);
  return cfg;
}

// Apply a partial config (gateway/model) to an existing tenant.
function patchConfig(agentId, patch) {
  const cur = readJson(configPath(agentId), null);
  if (!cur) return null;
  const next = deepMerge(cur, patch);
  writeJson(configPath(agentId), next);
  return next;
}

function writeCompose(agentId, plan, gwToken, opts) {
  const dir = nodeDir(agentId);
  fs.mkdirSync(path.join(dir, '.openclaw'), { recursive: true });
  const o = opts || {};
  const env = [
    'OPENCLAW_HOME=/home/node',
    'OPENCLAW_STATE_DIR=/home/node/.openclaw',
    'OPENCLAW_CONFIG_PATH=/home/node/.openclaw/openclaw.json',
    'OPENCLAW_GATEWAY_MODE=local',
    'OPENCLAW_GATEWAY_TOKEN=' + gwToken,
    'OPENCLAW_GATEWAY_PORT=' + (o.port || GATEWAY_PORT),
    'OPENCLAW_ALLOW_INSECURE_PRIVATE_WS=1',
    'AGENT_ID=' + agentId,
    'SLU2_AGENT_ID=' + agentId,
    'SLU2_AGENT_NAME=' + (o.name || agentId),
    'SLU2_GATEWAY_TOKEN=' + gwToken,
    'SLU2_GATEWAY_PORT=' + (o.port || GATEWAY_PORT),
    'SLU2_SOUL_FILE=/home/node/.openclaw/SOUL.md',
    'SLU2_MODEL=' + (o.model || MODEL_PRIMARY),
    'SLU2_MODEL_FALLBACKS=' + (o.fallbacks || ['openrouter/meta-llama/llama-3.3-70b-instruct:free']).join(','),
    'PLAN=' + plan
  ];
  if (o.channels) env.push('SLU2_CHANNELS=' + JSON.stringify(o.channels));
  if (o.relayKey) env.push('SLU2_RELAY_KEY=' + o.relayKey);

  const compose = [
    'services:',
    '  ' + agentName(agentId) + ':',
    '    image: ' + (o.image || IMAGE),
    '    container_name: ' + agentName(agentId),
    '    restart: unless-stopped',
    '    environment:',
    ...env.map((e) => '      - ' + e),
    '    volumes:',
    '      - ./.openclaw:/home/node/.openclaw',
    '    networks:',
    '      - ' + NETWORK,
    '    labels:',
    '      com.slu2.agent-id: "' + agentId + '"',
    '      com.slu2.plan: "' + plan + '"',
    'networks:',
    '  ' + NETWORK + ':',
    '    external: true',
    ''
  ].join('\n');
  const file = path.join(dir, 'docker-compose.yml');
  fs.writeFileSync(file, compose);
  return file;
}

/* ------------------------------------------------------------------ runtime */

async function containerState(agentId) {
  const r = await run('docker', ['inspect', '--format', '{{.State.Status}}', agentName(agentId)]);
  return r.ok ? r.stdout.trim() : null;
}

async function imageDigest(image) {
  const r = await run('docker', ['image', 'inspect', '--format', '{{index .RepoDigests 0}}', image]);
  return r.ok ? r.stdout.trim() : '';
}

async function restart(agentId) {
  return run('docker', ['restart', agentName(agentId)]);
}

// Pull the base image. Uses a GHCR read token when one is in the vault.
async function pullImage() {
  if (fs.existsSync(GHCR_TOKEN_FILE)) {
    try {
      const t = fs.readFileSync(GHCR_TOKEN_FILE, 'utf8').trim();
      if (t) {
        const login = await run('docker', ['login', 'ghcr.io', '-u', GHCR_USER, '--password-stdin'], { input: t });
        if (!login.ok) log('ghcr login failed: ' + (login.stderr || login.error).slice(0, 200));
      }
    } catch (e) { log('ghcr login error: ' + e.message); }
  }
  const p = await run('docker', ['pull', IMAGE]);
  log('pull ' + IMAGE + ' ok=' + p.ok + (p.ok ? '' : ' err=' + (p.error || p.stderr).slice(0, 200)));
  return p.ok;
}

/* ---------------------------------------------------------------- lifecycle */

async function provision(customerId, plan, opts) {
  const o = opts || {};
  const agentId = slug(customerId);
  const dir = nodeDir(agentId);
  fs.mkdirSync(stateDir(agentId), { recursive: true });

  const soulFile = path.join(stateDir(agentId), 'SOUL.md');
  if (o.soul) fs.writeFileSync(soulFile, String(o.soul));
  else if (!fs.existsSync(soulFile)) {
    fs.writeFileSync(soulFile, '# Agent for ' + customerId + '\n\nSLU2 subscriber agent (' + plan + ').\n');
  }

  const gwToken = 'ocgw_' + crypto.randomBytes(24).toString('hex');
  const relayKey = 'slu2_' + crypto.randomBytes(24).toString('hex');
  writeOpenClawConfig(agentId, gwToken, { model: o.model, fallbacks: o.fallbacks });
  upsertEnv(path.join(stateDir(agentId), '.env'), 'SLU2_RELAY_KEY', relayKey);
  writeJson(path.join(stateDir(agentId), 'relay-key.json'),
    { key: relayKey, createdAt: new Date().toISOString() });

  await pullImage();
  const composeFile = writeCompose(agentId, plan, gwToken, {
    channels: o.channels, relayKey: relayKey, model: o.model, fallbacks: o.fallbacks
  });
  await run('docker', ['network', 'create', NETWORK]);
  const up = await run('docker', ['compose', '-f', composeFile, 'up', '-d', '--force-recreate']);
  log('provision ' + agentId + ' plan=' + plan + ' ok=' + up.ok + (up.ok ? '' : ' err=' + (up.error || up.stderr).slice(0, 300)));

  const out = {
    agentId,
    status: up.ok ? 'running' : 'compose-failed',
    plan,
    relayKey,
    image: IMAGE,
    detail: up.ok ? undefined : (up.error || up.stderr).slice(0, 500)
  };
  if (up.ok && o.rebuild) out.rebuild = await buildPerClient(agentId);
  return out;
}

// Bake this client's SOUL.md into a per-client image FROM the pulled base.
// Optional: the default flow keeps SOUL.md live in the tenant volume instead.
async function buildPerClient(agentId) {
  const dir = nodeDir(agentId);
  const tag = 'ghcr.io/veracitylife/slu2-openclaw:client-' + agentId;
  const df = [
    'FROM ' + IMAGE,
    'USER root',
    'COPY SOUL.md /home/node/.openclaw/SOUL.md',
    'COPY SOUL.md /home/node/.openclaw/workspace/SOUL.md',
    'USER node',
    ''
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'Dockerfile.client'), df);
  try { fs.copyFileSync(path.join(stateDir(agentId), 'SOUL.md'), path.join(dir, 'SOUL.md')); } catch (e) { /* ignore */ }
  const b = await run('docker', ['build', '-t', tag, '-f', path.join(dir, 'Dockerfile.client'), dir]);
  log('build client image ' + tag + ' ok=' + b.ok);
  return { image: tag, ok: b.ok, detail: b.ok ? undefined : (b.error || b.stderr).slice(0, 400) };
}

async function destroy(customerId) {
  const agentId = slug(customerId);
  const composeFile = path.join(nodeDir(agentId), 'docker-compose.yml');
  if (fs.existsSync(composeFile)) await run('docker', ['compose', '-f', composeFile, 'down', '-v']);
  await run('docker', ['rm', '-f', agentName(agentId)]);
  const keyFile = path.join(stateDir(agentId), 'relay-key.json');
  if (fs.existsSync(keyFile)) fs.writeFileSync(keyFile, JSON.stringify({ revokedAt: new Date().toISOString() }, null, 2));
  log('destroy ' + agentId);
  return { customerId, agentId, status: 'destroyed' };
}

async function listAgents() {
  const r = await run('docker', ['ps', '-a', '--filter', 'label=com.slu2.agent-id',
    '--format', '{{.Names}}|{{.State}}|{{.Label "com.slu2.agent-id"}}|{{.Label "com.slu2.plan"}}']);
  if (!r.ok) return [];
  return r.stdout.split('\n').filter(Boolean).map((line) => {
    const p = line.split('|');
    return { container: p[0], state: p[1], agentId: p[2], plan: p[3] };
  });
}

/* ------------------------------------------------------------------ actions */

function writeSoul(agentId, body) {
  const s = stateDir(agentId);
  fs.mkdirSync(path.join(s, 'workspace'), { recursive: true });
  fs.writeFileSync(path.join(s, 'SOUL.md'), String(body));
  fs.writeFileSync(path.join(s, 'workspace', 'SOUL.md'), String(body));
}

function readSoul(agentId) {
  try { return fs.readFileSync(path.join(stateDir(agentId), 'SOUL.md'), 'utf8'); } catch (e) { return null; }
}

async function rotateTokens(agentId, which) {
  const out = {};
  const cfg = readJson(configPath(agentId), null);
  if (!cfg) return { error: 'Agent not found' };
  const envFile = path.join(stateDir(agentId), '.env');

  if (which === 'gateway' || which === 'both') {
    const gwToken = 'ocgw_' + crypto.randomBytes(24).toString('hex');
    cfg.gateway = cfg.gateway || {};
    cfg.gateway.auth = { mode: 'token', token: gwToken };
    writeJson(configPath(agentId), cfg);
    upsertEnv(envFile, 'SLU2_GATEWAY_TOKEN', gwToken);
    out.gatewayToken = gwToken;
  }
  if (which === 'relay' || which === 'both') {
    const relayKey = 'slu2_' + crypto.randomBytes(24).toString('hex');
    writeJson(path.join(stateDir(agentId), 'relay-key.json'),
      { key: relayKey, createdAt: new Date().toISOString() });
    upsertEnv(envFile, 'SLU2_RELAY_KEY', relayKey);
    out.relayKey = relayKey;
  }
  await restart(agentId);
  return out;
}

async function setGateway(agentId, body) {
  const patch = {};
  const gw = {};
  if (body.port) gw.port = parseInt(body.port, 10);
  if (body.bind) gw.bind = String(body.bind);
  if (body.token) gw.auth = { mode: 'token', token: String(body.token) };
  if (body.publicUrl) gw.publicUrl = String(body.publicUrl);
  if (Object.keys(gw).length) patch.gateway = gw;

  const model = {};
  if (body.model) model.primary = String(body.model);
  if (Array.isArray(body.fallbacks)) model.fallbacks = body.fallbacks.map(String);
  if (Object.keys(model).length) patch.agents = { defaults: { model: model } };

  if (!Object.keys(patch).length) return { error: 'Nothing to change' };
  const next = patchConfig(agentId, patch);
  if (!next) return { error: 'Agent not found' };
  await restart(agentId);
  return { agentId, updated: Object.keys(patch), gateway: next.gateway };
}

async function connectChannel(agentId, kind, body) {
  const state = await containerState(agentId);
  if (!state) return { code: 404, data: { error: 'Agent not found' } };

  const args = ['exec', agentName(agentId), 'openclaw', 'channels', 'add', '--channel', kind];
  if (body.token) args.push('--token', String(body.token));
  if (body.account) args.push('--account', String(body.account));
  if (body.name) args.push('--name', String(body.name));

  let ok = false;
  let detail = '';
  if (state === 'running') {
    const r = await run('docker', args);
    ok = r.ok;
    detail = (r.stdout + r.stderr).slice(0, 500);
    for (const [k, v] of Object.entries(body)) {
      if (['token', 'account', 'name'].includes(k) || v === null || v === undefined) continue;
      const s = await run('docker', ['exec', agentName(agentId), 'openclaw', 'config', 'set',
        'channels.' + kind + '.' + k, String(v)]);
      if (!s.ok) detail += ' | ' + k + ': ' + (s.stderr || '').slice(0, 150);
    }
  } else {
    // Container down: write the config directly so the next start picks it up.
    const patch = { channels: {} };
    patch.channels[kind] = Object.assign({ enabled: true }, body);
    patchConfig(agentId, patch);
    ok = true;
    detail = 'container not running; config written directly';
  }

  const chFile = path.join(stateDir(agentId), 'channels.json');
  const chans = readJson(chFile, {});
  const safe = Object.assign({}, body);
  for (const s of ['token', 'appToken', 'signingSecret', 'accessToken', 'refreshToken']) {
    if (safe[s]) safe[s] = 'set';
  }
  safe.connectedAt = new Date().toISOString();
  chans[kind] = safe;
  writeJson(chFile, chans);

  if (state === 'running') await restart(agentId);
  return { code: 200, data: { agentId, channel: kind, connected: ok, detail: detail || undefined } };
}

async function removeChannel(agentId, kind) {
  const state = await containerState(agentId);
  if (state === 'running') {
    await run('docker', ['exec', agentName(agentId), 'openclaw', 'channels', 'remove', '--channel', kind]);
  }
  const chFile = path.join(stateDir(agentId), 'channels.json');
  const chans = readJson(chFile, {});
  delete chans[kind];
  writeJson(chFile, chans);
  const patch = { channels: {} };
  patch.channels[kind] = null;
  patchConfig(agentId, patch);
  await restart(agentId);
  return { agentId, channel: kind, removed: true };
}

function listChannels(agentId) {
  const chans = readJson(path.join(stateDir(agentId), 'channels.json'), {});
  const out = {};
  for (const [k, v] of Object.entries(chans)) {
    out[k] = { connectedAt: v.connectedAt || null, account: v.account || null, name: v.name || null };
  }
  return out;
}

async function status(agentId) {
  const dir = nodeDir(agentId);
  if (!fs.existsSync(dir)) return null;
  const cfg = readJson(configPath(agentId), null);
  const state = await containerState(agentId);
  return {
    agentId,
    state: state || 'absent',
    image: IMAGE,
    imageDigest: await imageDigest(IMAGE),
    gatewayPort: cfg && cfg.gateway ? cfg.gateway.port : null,
    gatewayBind: cfg && cfg.gateway ? cfg.gateway.bind : null,
    model: cfg && cfg.agents && cfg.agents.defaults && cfg.agents.defaults.model
      ? cfg.agents.defaults.model.primary : null,
    hasSoul: fs.existsSync(path.join(stateDir(agentId), 'SOUL.md')),
    channels: listChannels(agentId)
  };
}

/* --------------------------------------------------------------------- chat */

function lastUserMessage(body) {
  if (Array.isArray(body.messages)) {
    for (let i = body.messages.length - 1; i >= 0; i--) {
      const m = body.messages[i];
      if (m && m.role === 'user' && typeof m.content === 'string') return m.content;
    }
  }
  return String(body.message || '');
}

async function chat(agentId, body) {
  const cfgFile = configPath(agentId);
  if (!fs.existsSync(cfgFile)) return { code: 404, data: { error: 'Agent not found' } };
  const msg = lastUserMessage(body).slice(0, 100000);
  if (!msg.trim()) return { code: 400, data: { error: 'Empty message' } };
  fs.writeFileSync(path.join(stateDir(agentId), 'chat-in.txt'), msg, 'utf8');
  const sk = 'agent:main:' + String(body.sessionKey || ('slu2-' + agentId)).replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 120);
  const r = await run('docker', ['exec', agentName(agentId), 'openclaw', 'agent',
    '--agent', 'main', '--message-file', '/home/node/.openclaw/chat-in.txt',
    '--json', '--session-key', sk, '--timeout', '200']);
  if (!r.ok) return { code: 502, data: { error: ('agent turn failed: ' + (r.stderr || r.error)).slice(0, 600) } };
  const out = r.stdout.trim();
  let reply = '';
  try {
    const j = JSON.parse(out);
    reply = j.reply || j.text || (j.result && (j.result.reply || j.result.text)) ||
      (j.message && j.message.content) || (j.output && j.output.text) || '';
  } catch (e) { reply = out; }
  if (!reply) return { code: 502, data: { error: 'No reply from agent', raw: out.slice(0, 400) } };
  return { code: 200, data: { choices: [{ message: { role: 'assistant', content: reply } }] } };
}

/* ------------------------------------------------------------------- routes */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean);
  const method = req.method;

  if (method === 'GET' && url.pathname === '/health') {
    return json(res, 200, { ok: true, service: 'slu2-provision', image: IMAGE, template: fs.existsSync(TEMPLATE_FILE) });
  }

  if (!authOk(req)) return json(res, 401, { error: 'Unauthorized' });

  if (method === 'GET' && url.pathname === '/agents') {
    return json(res, 200, { agents: await listAgents() });
  }

  if (method === 'POST' && url.pathname === '/provision-agent') {
    const b = await readBody(req);
    if (!b || !b.customerId) return json(res, 400, { error: 'customerId required' });
    return json(res, 200, await provision(b.customerId, b.plan || 'standard', b));
  }

  if (method === 'POST' && url.pathname === '/destroy-agent') {
    const b = await readBody(req);
    if (!b || !b.customerId) return json(res, 400, { error: 'customerId required' });
    return json(res, 200, await destroy(b.customerId));
  }

  if (parts[0] === 'agent' && parts.length === 2) {
    const id = parts[1];
    if (!safeId(id)) return json(res, 400, { error: 'Invalid agent id' });
    const s = await status(id);
    return json(res, s ? 200 : 404, s || { error: 'Agent not found' });
  }

  if (parts[0] === 'agent' && parts.length >= 3) {
    const id = parts[1];
    const action = parts[2];
    if (!safeId(id)) return json(res, 400, { error: 'Invalid agent id' });
    if (!fs.existsSync(nodeDir(id))) return json(res, 404, { error: 'Agent not found' });

    if (action === 'soul' && method === 'POST') {
      const b = (await readBody(req)) || {};
      if (!b.soul) return json(res, 400, { error: 'soul required' });
      writeSoul(id, b.soul);
      if (b.reload !== false) await restart(id);
      log('soul updated ' + id);
      return json(res, 200, { agentId: id, updated: true, bytes: String(b.soul).length });
    }
    if (action === 'soul' && method === 'GET') {
      const s = readSoul(id);
      return json(res, s === null ? 404 : 200, s === null ? { error: 'No SOUL.md' } : { agentId: id, soul: s });
    }
    if (action === 'tokens' && method === 'POST') {
      const b = (await readBody(req)) || {};
      const which = ['gateway', 'relay', 'both'].includes(b.rotate) ? b.rotate : 'both';
      const r = await rotateTokens(id, which);
      if (r.error) return json(res, 404, r);
      log('tokens rotated ' + id + ' (' + which + ')');
      return json(res, 200, Object.assign({ agentId: id, rotated: which }, r));
    }
    if (action === 'gateway' && method === 'POST') {
      const b = (await readBody(req)) || {};
      const r = await setGateway(id, b);
      if (r.error) return json(res, 400, r);
      log('gateway updated ' + id);
      return json(res, 200, r);
    }
    if (action === 'reload' && method === 'POST') {
      await restart(id);
      return json(res, 200, { agentId: id, reloaded: true });
    }
    if (action === 'build' && method === 'POST') {
      const r = await buildPerClient(id);
      return json(res, r.ok ? 200 : 500, Object.assign({ agentId: id }, r));
    }
    if (action === 'channels' && parts.length === 3 && method === 'GET') {
      return json(res, 200, { agentId: id, channels: listChannels(id) });
    }
    if (action === 'channels' && parts.length === 4 && method === 'POST') {
      const kind = parts[3];
      if (!/^[a-z0-9-]{2,32}$/.test(kind)) return json(res, 400, { error: 'Invalid channel' });
      const b = (await readBody(req)) || {};
      const out = await connectChannel(id, kind, b);
      log('channel ' + kind + ' ' + id + ' ok=' + out.data.connected);
      return json(res, out.code, out.data);
    }
    if (action === 'channels' && parts.length === 5 && parts[4] === 'remove' && method === 'POST') {
      const kind = parts[3];
      if (!/^[a-z0-9-]{2,32}$/.test(kind)) return json(res, 400, { error: 'Invalid channel' });
      return json(res, 200, await removeChannel(id, kind));
    }
    if (action === 'config' && method === 'POST') {
      const b = (await readBody(req)) || {};
      const envFile = path.join(stateDir(id), '.env');
      if (b.soul) writeSoul(id, b.soul);
      if (b.llmKey) upsertEnv(envFile, 'LLM_KEY', String(b.llmKey));
      if (b.channels) writeJson(path.join(stateDir(id), 'channels.json'), b.channels);
      await restart(id);
      return json(res, 200, { agentId: id, updated: true });
    }
    if (action === 'rotate-key' && method === 'POST') {
      const r = await rotateTokens(id, 'relay');
      return json(res, 200, { agentId: id, relayKey: r.relayKey, rotated: true });
    }
    if (action === 'chat' && method === 'POST') {
      const b = (await readBody(req)) || {};
      const out = await chat(id, b);
      return json(res, out.code, out.data);
    }
  }

  return json(res, 404, { error: 'Not found' });
});

server.listen(PORT, BIND, () => log('slu2-provision listening on ' + BIND + ':' + PORT));
