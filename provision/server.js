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
//   GET  /agent/:id                       live status + image digest + gateway url
//   POST /provision-agent                 { customerId, plan, soul?, model?, channels? }
//   POST /destroy-agent                   { customerId }
//   POST /agent/:id/soul                  { soul }            set SOUL.md
//   GET  /agent/:id/soul                                       read SOUL.md
//   POST /agent/:id/tokens                { rotate: 'gateway'|'relay'|'both' }
//   POST /agent/:id/gateway               { port?, bind?, model?, fallbacks?, publicUrl? }
//   POST /agent/:id/channels/:kind        { ... }   connect telegram|slack|whatsapp
//   GET  /agent/:id/channels                           list connected channels
//   GET  /agent/:id/channels/status                    live channel status (probe)
//   GET  /agent/:id/channels/whatsapp/qr               current WhatsApp pairing QR
//   POST /agent/:id/channels/:kind/remove              disconnect a channel
//   POST /agent/:id/config                { soul?, llmKey?, channels? }  (legacy bulk form)
//   POST /agent/:id/reload                restart the container
//   POST /agent/:id/chat                  { messages, sessionKey }   one agent turn
//
// 2026-12-04 (Hephaestus): image is pulled from GHCR (the custom SLU2 base);
// per-client uniqueness is applied at container start by the image entrypoint
// and live through the routes above.
//
// Channel CLI contract, verified against OpenClaw 2026.9.5 inside the image:
//   openclaw channels add --agent main --channel telegram --token <botToken>
//   openclaw channels add --agent main --channel slack --bot-token <t> --app-token <t>
//   openclaw channels login --agent main --channel whatsapp   (QR pairing)
//   openclaw channels remove --agent main --channel <kind> --delete
// `--agent main` is required: without an explicit agent the non-interactive
// add/login/remove refuses to pick a workspace owner.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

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
const MODEL_PRIMARY = process.env.MODEL_PRIMARY || 'openrouter/google/gemini-2.5-flash-lite';
// Free models are the fallback for when the paid budget runs out or fails.
const MODEL_FALLBACKS = (process.env.MODEL_FALLBACKS || 'openrouter/google/gemma-4-31b-it:free,openrouter/google/gemma-4-26b-a4b-it:free').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
const GHCR_USER = process.env.GHCR_USER || 'veracitylife';
const GHCR_TOKEN_FILE = process.env.GHCR_TOKEN_FILE || path.join(HOME, '.openclaw', 'vault', 'ghcr-read-token');
const AGENT_NAME = process.env.OPENCLAW_AGENT_NAME || 'main';
// Provider keys handed to every tenant container. The template's provider
// entries use the env-var NAME as their apiKey, so the container must have
// these set. Sourced from the OpenClaw vault by ops, never committed.
const LLM_ENV_FILE = process.env.SLU2_LLM_ENV_FILE || path.join(BASE_DIR, 'tenant-llm.env');

const token = fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, 'utf8').trim() : '';
if (!token) { console.error('FATAL: provision token missing at ' + TOKEN_FILE); process.exit(1); }
fs.mkdirSync(NODES_DIR, { recursive: true });

function log(msg) {
  const line = new Date().toISOString() + ' ' + msg + '\n';
  try { fs.appendFileSync(LOG_FILE, line); } catch (e) { /* ignore */ }
  process.stdout.write(line);
}

// spawn-based runner: supports stdin (for `docker login --password-stdin`) and
// a hard timeout. Never echoes the stdin payload.
function run(cmd, args, opts) {
  const o = opts || {};
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ ok: false, stdout: '', stderr: '', error: String(e.message || e) });
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      finish(new Error('timeout after ' + (o.timeout || 600000) + 'ms'));
    }, o.timeout || 600000);
    function finish(err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: !err, stdout, stderr, error: err ? String(err.message || err) : '' });
    }
    child.stdout.on('data', (d) => { stdout += d; if (stdout.length > 8e6) stdout = stdout.slice(-4e6); });
    child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 8e6) stderr = stderr.slice(-4e6); });
    child.on('error', (e) => finish(e));
    child.on('close', (code) => finish(code === 0 ? null : new Error('exit code ' + code)));
    try {
      if (o.input !== undefined) child.stdin.write(o.input);
      child.stdin.end();
    } catch (e) { /* stdin may already be closed */ }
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

// Provider API keys for tenant containers, read from a 0600 env file on the
// node (values live in the OpenClaw vault, never in the repo). Lines are plain
// KEY=value; comments and blanks are skipped. '$' is escaped for compose.
function tenantLlmEnv() {
  const out = [];
  let text = '';
  try { text = fs.readFileSync(LLM_ENV_FILE, 'utf8'); } catch (e) { return out; }
  for (let line of text.split('\n')) {
    line = line.trim();
    if (!line || line[0] === '#') continue;
    const i = line.indexOf('=');
    if (i <= 0) continue;
    out.push(line.replace(/\$/g, '$$'));
  }
  return out;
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

// A model reference is "provider/model"; the provider is the part before the first slash.
function providerOf(modelRef) {
  const s = String(modelRef || '');
  const i = s.indexOf('/');
  return i > 0 ? s.slice(0, i) : '';
}

function writeOpenClawConfig(agentId, gwToken, opts) {
  const tpl = loadTemplate() || {};
  const o = opts || {};
  const agents = JSON.parse(JSON.stringify(tpl.agents || {}));
  agents.defaults = agents.defaults || {};

  // Only keep providers we can actually ship into a tenant container. Providers
  // whose apiKey is a vault reference are dropped, so every model reference to
  // them must be dropped too or the agent fails with "Unknown model".
  const providers = safeProviders(tpl);
  const known = {};
  for (const k of Object.keys(providers)) known[k] = true;
  const available = (m) => !!known[providerOf(m)];

  if (agents.defaults.models && typeof agents.defaults.models === 'object') {
    for (const key of Object.keys(agents.defaults.models)) {
      if (!available(key)) delete agents.defaults.models[key];
    }
  }

  const wantedPrimary = o.model || MODEL_PRIMARY;
  const wantedFallbacks = o.fallbacks || MODEL_FALLBACKS;
  const primary = available(wantedPrimary) ? wantedPrimary : MODEL_PRIMARY;
  const fallbacks = wantedFallbacks.filter(available);
  agents.defaults.model = fallbacks.length
    ? { primary: primary, fallbacks: fallbacks }
    : { primary: primary };

  // Per-agent entries carry their own model in the template, and those
  // references point at dropped providers too. Align every entry with the
  // pruned default so no agent asks for a model we did not ship.
  if (agents.entries && typeof agents.entries === 'object') {
    for (const k of Object.keys(agents.entries)) {
      const e = agents.entries[k];
      if (e && typeof e === 'object' && e.model) {
        e.model = JSON.parse(JSON.stringify(agents.defaults.model));
      }
    }
  }

  // Prune the model allow-list to the providers we actually ship.
  if (agents.defaults.modelPolicy && Array.isArray(agents.defaults.modelPolicy.allow)) {
    agents.defaults.modelPolicy.allow = agents.defaults.modelPolicy.allow.filter(available);
  }

  const cfg = {
    gateway: {
      port: parseInt(o.port || GATEWAY_PORT, 10),
      mode: 'local',
      bind: o.bind || 'lan',
      auth: { mode: 'token', token: gwToken }
    },
    auth: tpl.auth || {},
    agents: agents,
    models: Object.assign({}, tpl.models || {}, { providers: providers }),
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
    'SLU2_MODEL_FALLBACKS=' + (o.fallbacks || MODEL_FALLBACKS).join(','),
    'PLAN=' + plan
  ];
  if (o.channels) env.push('SLU2_CHANNELS=' + JSON.stringify(o.channels));
  if (o.relayKey) env.push('SLU2_RELAY_KEY=' + o.relayKey);
  for (const line of tenantLlmEnv()) env.push(line);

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
// A denied pull is not fatal while the image is already present locally: the
// container can still start from the cached tag, and the failure is logged.
async function pullImage() {
  if (fs.existsSync(GHCR_TOKEN_FILE)) {
    try {
      const t = fs.readFileSync(GHCR_TOKEN_FILE, 'utf8').trim();
      if (t) {
        const login = await run('docker', ['login', 'ghcr.io', '-u', GHCR_USER, '--password-stdin'], { input: t });
        if (!login.ok) log('ghcr login failed: ' + (login.stderr || login.error).slice(0, 200));
        else log('ghcr login ok as ' + GHCR_USER);
      }
    } catch (e) { log('ghcr login error: ' + e.message); }
  }
  const p = await run('docker', ['pull', IMAGE]);
  if (p.ok) { log('pull ' + IMAGE + ' ok'); return { ok: true, cached: false }; }
  const have = await run('docker', ['image', 'inspect', '--format', '{{.Id}}', IMAGE]);
  const cached = have.ok && !!have.stdout.trim();
  log('pull ' + IMAGE + ' failed (cached=' + cached + '): ' + (p.error || p.stderr).slice(0, 200));
  return { ok: false, cached: cached };
}

/* ---------------------------------------------------------------- lifecycle */

// Build a per-client image that bakes this tenant's SOUL.md into the image.
// Carried over from the earlier host build; the base image is still the GHCR
// one, so this only adds a thin layer and is optional.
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

async function provision(customerId, plan, opts) {
  const o = opts || {};
  const agentId = slug(customerId);
  const dir = nodeDir(agentId);
  fs.mkdirSync(stateDir(agentId), { recursive: true });

  const soulFile = path.join(stateDir(agentId), 'SOUL.md');
  if (o.soul) writeSoul(agentId, o.soul);
  else if (!fs.existsSync(soulFile)) {
    fs.writeFileSync(soulFile, '# Agent for ' + customerId + '\n\nSLU2 subscriber agent (' + plan + ').\n');
    fs.mkdirSync(path.join(stateDir(agentId), 'workspace'), { recursive: true });
    fs.writeFileSync(path.join(stateDir(agentId), 'workspace', 'SOUL.md'), fs.readFileSync(soulFile, 'utf8'));
  }

  const gwToken = 'ocgw_' + crypto.randomBytes(24).toString('hex');
  const relayKey = 'slu2_' + crypto.randomBytes(24).toString('hex');
  writeOpenClawConfig(agentId, gwToken, { model: o.model, fallbacks: o.fallbacks });
  upsertEnv(path.join(stateDir(agentId), '.env'), 'SLU2_RELAY_KEY', relayKey);
  writeJson(path.join(stateDir(agentId), 'relay-key.json'),
    { key: relayKey, createdAt: new Date().toISOString() });

  const pull = await pullImage();
  const composeFile = writeCompose(agentId, plan, gwToken, {
    channels: o.channels, relayKey: relayKey, model: o.model, fallbacks: o.fallbacks
  });
  await run('docker', ['network', 'create', NETWORK]);
  const up = await run('docker', ['compose', '-f', composeFile, 'up', '-d', '--force-recreate']);
  log('provision ' + agentId + ' plan=' + plan + ' ok=' + up.ok + (up.ok ? '' : ' err=' + (up.error || up.stderr).slice(0, 300)));

  return {
    agentId,
    status: up.ok ? 'running' : 'compose-failed',
    plan,
    relayKey,
    image: IMAGE,
    imagePull: pull,
    detail: up.ok ? undefined : (up.error || up.stderr).slice(0, 500)
  };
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

/* ----------------------------------------------------------------- channels */

const SECRET_FIELDS = ['token', 'botToken', 'appToken', 'userToken', 'signingSecret',
  'accessToken', 'refreshToken', 'password', 'privateKey'];

function maskSecrets(obj) {
  const safe = Object.assign({}, obj || {});
  for (const s of SECRET_FIELDS) if (safe[s]) safe[s] = 'set';
  return safe;
}

// Build the `openclaw channels add` argv for a channel, using each plugin's
// own credential flags. Telegram takes --token; Slack takes --bot-token and
// --app-token (plus optional user token / signing secret). WhatsApp has no
// credential flag: it pairs by QR through `channels login`.
function channelAddArgs(agentId, kind, body) {
  const args = ['exec', agentName(agentId), 'openclaw', 'channels', 'add',
    '--agent', AGENT_NAME, '--channel', kind];
  if (kind === 'telegram') {
    const t = body.token || body.botToken;
    if (t) args.push('--token', String(t));
  } else if (kind === 'slack') {
    const bt = body.botToken || body.token;
    if (bt) args.push('--bot-token', String(bt));
    if (body.appToken) args.push('--app-token', String(body.appToken));
    if (body.userToken) args.push('--user-token', String(body.userToken));
    if (body.signingSecret) args.push('--signing-secret', String(body.signingSecret));
    if (body.identity) args.push('--identity', String(body.identity));
    if (body.mode) args.push('--mode', String(body.mode));
  } else {
    // Generic fallback: pass --token when the caller supplied one.
    if (body.token) args.push('--token', String(body.token));
  }
  if (body.account) args.push('--account', String(body.account));
  if (body.name) args.push('--name', String(body.name));
  return args;
}

// Extra, non-flag settings are written straight to config (channels.<kind>.<k>).
function channelConfigExtras(kind, body) {
  const skip = ['token', 'botToken', 'appToken', 'userToken', 'signingSecret',
    'account', 'name', 'identity', 'mode'];
  const out = {};
  for (const [k, v] of Object.entries(body || {})) {
    if (skip.includes(k) || v === null || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

function whatsappLogPath(agentId) { return path.join(stateDir(agentId), 'whatsapp-login.log'); }

function stripAnsi(s) {
  return String(s || '')
    .replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\u001b\][^\u0007]*\u0007/g, '')
    .replace(/\r/g, '');
}

async function connectChannel(agentId, kind, body) {
  const state = await containerState(agentId);
  if (!state) return { code: 404, data: { error: 'Agent not found' } };

  // WhatsApp is QR-only: start the pairing login and let the dashboard show it.
  if (kind === 'whatsapp') {
    if (state !== 'running') return { code: 409, data: { error: 'Agent container is not running' } };
    const started = await startWhatsappPairing(agentId);
    return { code: started.ok ? 200 : 502, data: started };
  }

  let ok = false;
  let detail = '';
  if (state === 'running') {
    const r = await run('docker', channelAddArgs(agentId, kind, body), { timeout: 120000 });
    ok = r.ok;
    detail = (r.stdout + r.stderr).slice(0, 500).trim();
    const extras = channelConfigExtras(kind, body);
    for (const [k, v] of Object.entries(extras)) {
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
  const safe = maskSecrets(body);
  safe.connectedAt = new Date().toISOString();
  chans[kind] = safe;
  writeJson(chFile, chans);

  if (state === 'running') await restart(agentId);
  return { code: ok ? 200 : 502, data: { agentId, channel: kind, connected: ok, detail: detail || undefined } };
}

async function startWhatsappPairing(agentId) {
  const logFile = whatsappLogPath(agentId);
  try { fs.writeFileSync(logFile, ''); } catch (e) { /* ignore */ }
  const inner = 'script -qec "openclaw channels login --agent ' + AGENT_NAME + ' --channel whatsapp" /dev/null > ' +
    '/home/node/.openclaw/whatsapp-login.log 2>&1';
  const r = await run('docker', ['exec', '-d', agentName(agentId), 'sh', '-c', inner]);
  const chFile = path.join(stateDir(agentId), 'channels.json');
  const chans = readJson(chFile, {});
  chans.whatsapp = Object.assign({}, chans.whatsapp, { pairing: true, connectedAt: new Date().toISOString() });
  writeJson(chFile, chans);
  log('whatsapp pairing started ' + agentId + ' ok=' + r.ok);
  return { agentId, channel: 'whatsapp', pairing: true, started: r.ok,
    detail: r.ok ? undefined : (r.stderr || r.error).slice(0, 300) };
}

async function whatsappQr(agentId) {
  const logFile = whatsappLogPath(agentId);
  let raw = '';
  try { raw = fs.readFileSync(logFile, 'utf8'); } catch (e) { raw = ''; }
  const clean = stripAnsi(raw);
  const paired = /success|linked|connected|paired/i.test(clean) && !/scan this qr/i.test(clean);
  const cfg = readJson(configPath(agentId), null);
  const configured = !!(cfg && cfg.channels && cfg.channels.whatsapp && cfg.channels.whatsapp.enabled);
  // Keep only the QR block (the block-character art) for display.
  const lines = clean.split('\n').filter((l) => /[▀▄█]/.test(l));
  return {
    agentId,
    channel: 'whatsapp',
    paired: paired || configured,
    qr: lines.slice(-24).join('\n'),
    hasQr: lines.length > 0,
    raw: lines.length ? undefined : clean.slice(-600)
  };
}

async function channelStatus(agentId) {
  const state = await containerState(agentId);
  if (state !== 'running') return { agentId, state: state || 'absent', channels: {}, note: 'container not running' };
  const r = await run('docker', ['exec', agentName(agentId), 'openclaw', 'channels', 'status', '--json'],
    { timeout: 60000 });
  let parsed = null;
  if (r.ok) { try { parsed = JSON.parse(r.stdout); } catch (e) { parsed = null; } }
  return {
    agentId,
    state,
    live: !!parsed,
    channels: parsed || undefined,
    detail: parsed ? undefined : (r.stdout + r.stderr).slice(0, 600)
  };
}

async function removeChannel(agentId, kind) {
  const state = await containerState(agentId);
  let detail = '';
  if (state === 'running') {
    const r = await run('docker', ['exec', agentName(agentId), 'openclaw', 'channels', 'remove',
      '--agent', AGENT_NAME, '--channel', kind, '--delete'], { timeout: 90000 });
    detail = (r.stdout + r.stderr).slice(0, 300).trim();
    if (kind === 'whatsapp') await run('docker', ['exec', agentName(agentId), 'sh', '-c', 'pkill -f "channels login" || true']);
  }
  const chFile = path.join(stateDir(agentId), 'channels.json');
  const chans = readJson(chFile, {});
  delete chans[kind];
  writeJson(chFile, chans);
  const patch = { channels: {} };
  patch.channels[kind] = null;
  patchConfig(agentId, patch);
  try { fs.rmSync(whatsappLogPath(agentId), { force: true }); } catch (e) { /* ignore */ }
  if (state === 'running') await restart(agentId);
  return { agentId, channel: kind, removed: true, detail: detail || undefined };
}

function listChannels(agentId) {
  const chans = readJson(path.join(stateDir(agentId), 'channels.json'), {});
  const out = {};
  for (const [k, v] of Object.entries(chans)) {
    out[k] = { connectedAt: v.connectedAt || null, account: v.account || null, name: v.name || null,
      pairing: v.pairing || undefined };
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
    '--agent', AGENT_NAME, '--message-file', '/home/node/.openclaw/chat-in.txt',
    '--json', '--session-key', sk, '--timeout', '200'], { timeout: 240000 });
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
    if (action === 'channels' && parts.length === 4 && parts[3] === 'status' && method === 'GET') {
      return json(res, 200, await channelStatus(id));
    }
    if (action === 'channels' && parts.length === 5 && parts[3] === 'whatsapp' && parts[4] === 'qr' && method === 'GET') {
      return json(res, 200, await whatsappQr(id));
    }
    if (action === 'channels' && parts.length === 4 && method === 'POST') {
      const kind = parts[3];
      if (!/^[a-z0-9-]{2,32}$/.test(kind)) return json(res, 400, { error: 'Invalid channel' });
      const b = (await readBody(req)) || {};
      const out = await connectChannel(id, kind, b);
      log('channel ' + kind + ' ' + id + ' ok=' + (out.data.connected !== undefined ? out.data.connected : out.data.pairing));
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
