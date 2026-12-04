#!/usr/bin/env node
'use strict';
// SLU2 per-tenant onboarding. Runs once at container start (see entrypoint.sh).
//
// Applies this tenant's unique properties from the environment the SLU2
// provisioning service sets on the container:
//
//   SLU2_AGENT_ID         tenant id (also AGENT_ID)
//   SLU2_AGENT_NAME       display name
//   SLU2_SOUL             SOUL.md body (inline)
//   SLU2_SOUL_FILE        path to a SOUL.md file inside the container
//   SLU2_MODEL            primary model id (provider/model)
//   SLU2_MODEL_FALLBACKS  comma-separated fallbacks
//   SLU2_GATEWAY_PORT     gateway port (default 18789)
//   SLU2_GATEWAY_TOKEN    gateway auth token
//   SLU2_CHANNELS         JSON: {"telegram":{"token":"..."},"slack":{...}}
//
// Everything is best effort: a failure is logged and the gateway still starts.
// The same operations are available live through the SLU2 -> OpenClaw API, so
// onboarding only has to establish the tenant's first-run state.

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const HOME = process.env.OPENCLAW_HOME || process.env.HOME || '/home/node';
const STATE = process.env.OPENCLAW_STATE_DIR || path.join(HOME, '.openclaw');
const CONFIG = process.env.OPENCLAW_CONFIG_PATH || path.join(STATE, 'openclaw.json');
const AGENT_ID = process.env.SLU2_AGENT_ID || process.env.AGENT_ID || 'main';

function log(m) { console.log('[slu2-agent] ' + m); }
function warn(m) { console.log('[slu2-agent] WARN ' + m); }

function oc(args, input) {
  const r = spawnSync('openclaw', args, {
    input: input === undefined ? undefined : input,
    encoding: 'utf8',
    timeout: 120000,
    env: process.env,
  });
  const out = String(r.stdout || '') + String(r.stderr || '');
  return { ok: r.status === 0, out: out.trim(), status: r.status };
}

/* ---------------------------------------------------------------- SOUL.md */

function applySoul() {
  let body = '';
  if (process.env.SLU2_SOUL_FILE && fs.existsSync(process.env.SLU2_SOUL_FILE)) {
    try { body = fs.readFileSync(process.env.SLU2_SOUL_FILE, 'utf8'); } catch (e) { warn('soul file: ' + e.message); }
  }
  if (!body && process.env.SLU2_SOUL) body = process.env.SLU2_SOUL;
  if (!body) { log('no SOUL.md supplied'); return; }

  const name = process.env.SLU2_AGENT_NAME || AGENT_ID;
  if (!/^#\s/.test(body.trim())) {
    body = '# ' + name + '\n\n' + body.trim() + '\n';
  }
  for (const target of [path.join(STATE, 'SOUL.md'), path.join(STATE, 'workspace', 'SOUL.md')]) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body, 'utf8');
      log('wrote ' + target);
    } catch (e) { warn('soul write ' + target + ': ' + e.message); }
  }
}

/* ------------------------------------------------------------ gateway/config */

function applyGateway() {
  const patch = {};
  const gw = {};
  if (process.env.SLU2_GATEWAY_PORT) gw.port = parseInt(process.env.SLU2_GATEWAY_PORT, 10);
  gw.mode = 'local';
  gw.bind = process.env.OPENCLAW_BIND || 'lan';
  if (process.env.SLU2_GATEWAY_TOKEN) {
    gw.auth = { mode: 'token', token: process.env.SLU2_GATEWAY_TOKEN };
  }
  if (Object.keys(gw).length) patch.gateway = gw;

  const model = {};
  if (process.env.SLU2_MODEL) model.primary = process.env.SLU2_MODEL;
  const fb = (process.env.SLU2_MODEL_FALLBACKS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (fb.length) model.fallbacks = fb;
  if (Object.keys(model).length) patch.agents = { defaults: { model: model } };

  if (!Object.keys(patch).length) { log('no gateway/model overrides'); return; }
  const r = oc(['config', 'patch', '--stdin'], JSON.stringify(patch));
  if (r.ok) log('gateway/model config patched');
  else warn('config patch failed: ' + r.out.slice(0, 300));
}

/* ------------------------------------------------------------------ plugins */

// Enable the channel plugins baked into the image, when their files are present.
function enableChannelPlugins() {
  const bases = [path.join(STATE, 'extensions'), path.join(STATE, 'npm', 'projects')];
  const want = [];
  for (const id of ['slack', 'whatsapp']) {
    try {
      const found = bases.some((b) => { try { return fs.existsSync(b) && fs.readdirSync(b).some((d) => d === id || d.indexOf('openclaw-' + id + '-') === 0); } catch (err) { return false; } });
      if (found) {
        want.push(id);
      }
    } catch (e) { /* ignore */ }
  }
  if (!want.length) { log('no extra channel plugins present'); return; }
  const r = oc(['plugins', 'enable'].concat(want));
  if (r.ok) log('channel plugins enabled: ' + want.join(', '));
  else warn('plugins enable failed: ' + r.out.slice(0, 300));
}

/* ---------------------------------------------------------------- channels */

function applyChannels() {
  const raw = process.env.SLU2_CHANNELS;
  if (!raw) { log('no channels to connect'); return; }
  let chans;
  try { chans = JSON.parse(raw); } catch (e) { warn('SLU2_CHANNELS is not JSON: ' + e.message); return; }
  if (!chans || typeof chans !== 'object') return;

  for (const [kind, cfgRaw] of Object.entries(chans)) {
    const cfg = (cfgRaw && typeof cfgRaw === 'object') ? cfgRaw : {};
    const args = ['channels', 'add', '--channel', kind];
    if (cfg.token) args.push('--token', String(cfg.token));
    if (cfg.account) args.push('--account', String(cfg.account));
    if (cfg.name) args.push('--name', String(cfg.name));
    const r = oc(args);
    if (r.ok) log('channel ' + kind + ' added');
    else warn('channel ' + kind + ' add failed: ' + r.out.slice(0, 300));

    // Any extra fields (Slack app token, signing secret, ...) go in by path.
    for (const [k, v] of Object.entries(cfg)) {
      if (['token', 'account', 'name'].includes(k)) continue;
      if (v === null || v === undefined) continue;
      const s = oc(['config', 'set', 'channels.' + kind + '.' + k, String(v)]);
      if (!s.ok) warn('config set channels.' + kind + '.' + k + ' failed: ' + s.out.slice(0, 200));
    }
  }
}

/* ------------------------------------------------------------------- state */

function writeStateFiles() {
  let chans = {};
  try { chans = process.env.SLU2_CHANNELS ? JSON.parse(process.env.SLU2_CHANNELS) : {}; } catch (e) { chans = {}; }
  const safe = {};
  for (const [k, v] of Object.entries(chans || {})) {
    const c = Object.assign({}, v);
    // Never write raw secrets to the dashboard-readable file.
    for (const secret of ['token', 'appToken', 'signingSecret', 'accessToken', 'refreshToken']) {
      if (c[secret]) c[secret] = 'set';
    }
    c.connectedAt = new Date().toISOString();
    safe[k] = c;
  }
  try {
    fs.writeFileSync(path.join(STATE, 'channels.json'), JSON.stringify(safe, null, 2));
  } catch (e) { warn('channels.json: ' + e.message); }

  if (process.env.SLU2_RELAY_KEY) {
    try {
      fs.writeFileSync(path.join(STATE, 'relay-key.json'),
        JSON.stringify({ key: process.env.SLU2_RELAY_KEY, createdAt: new Date().toISOString() }, null, 2));
    } catch (e) { warn('relay-key.json: ' + e.message); }
  }
}

function main() {
  log('onboarding agent ' + AGENT_ID + ' (state ' + STATE + ')');
  try { applySoul(); } catch (e) { warn('soul: ' + e.message); }
  try { applyGateway(); } catch (e) { warn('gateway: ' + e.message); }
  try { enableChannelPlugins(); } catch (e) { warn('plugins: ' + e.message); }
  try { applyChannels(); } catch (e) { warn('channels: ' + e.message); }
  try { writeStateFiles(); } catch (e) { warn('state: ' + e.message); }
  log('onboarding complete');
}

main();
