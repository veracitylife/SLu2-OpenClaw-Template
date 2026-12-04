'use strict';
// SLU2 protected user dashboard.
//
// Runs on the OpenClaw host next to the provisioning service, bound to the
// Tailscale interface only. It is the "protected user dashboard" from the
// SLU2 <-> OpenClaw plan: a logged-in operator surface that updates a
// subscriber's agent live (SOUL.md, gateway config, tokens, channels, chat)
// by proxying to the provisioning API. The provisioning Bearer token stays
// server-side and is never sent to the browser.
//
// Auth: a single operator password (file-backed, never in argv/env listing),
// exchanged for an HMAC-signed session cookie.
//
// Env
//   PORT / DASHBOARD_PORT     default 8790
//   BIND                      default 100.116.72.58 (Tailscale)
//   PROVISION_URL             default http://100.116.72.58:8787
//   PROVISION_TOKEN_FILE      default ~/.openclaw/provision-token
//   DASHBOARD_PASSWORD_FILE   default ~/.openclaw/slu2-dashboard/password
//   SESSION_SECRET_FILE       default ~/.openclaw/slu2-dashboard/session-secret

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HOME = process.env.HOME || '/home/brewuser';
const PORT = parseInt(process.env.PORT || process.env.DASHBOARD_PORT || '8790', 10);
const BIND = process.env.BIND || '100.116.72.58';
const PROVISION_URL = process.env.PROVISION_URL || 'http://100.116.72.58:8787';
const TOKEN_FILE = process.env.PROVISION_TOKEN_FILE || path.join(HOME, '.openclaw', 'provision-token');
const PASS_FILE = process.env.DASHBOARD_PASSWORD_FILE || path.join(HOME, '.openclaw', 'slu2-dashboard', 'password');
const SECRET_FILE = process.env.SESSION_SECRET_FILE || path.join(HOME, '.openclaw', 'slu2-dashboard', 'session-secret');
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h

function readOrCreate(file, bytes) {
  try { return fs.readFileSync(file, 'utf8').trim(); } catch (e) { /* create below */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const v = crypto.randomBytes(bytes || 32).toString('hex');
  fs.writeFileSync(file, v + '\n', { mode: 0o600 });
  return v;
}

const provisionToken = fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, 'utf8').trim() : '';
if (!provisionToken) { console.error('FATAL: provision token missing at ' + TOKEN_FILE); process.exit(1); }

// Operator password: read from file. If missing, generate one and print it once.
let operatorPassword = '';
if (fs.existsSync(PASS_FILE) && fs.readFileSync(PASS_FILE, 'utf8').trim()) {
  operatorPassword = fs.readFileSync(PASS_FILE, 'utf8').trim();
} else {
  operatorPassword = crypto.randomBytes(12).toString('base64url');
  fs.mkdirSync(path.dirname(PASS_FILE), { recursive: true });
  fs.writeFileSync(PASS_FILE, operatorPassword + '\n', { mode: 0o600 });
  console.log('[dashboard] generated operator password at ' + PASS_FILE + ' (value not printed; read the file)');
}
const sessionSecret = readOrCreate(SECRET_FILE, 32);

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));

/* ------------------------------------------------------------- sessions */

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', sessionSecret).update(body).digest('base64url');
  return body + '.' + mac;
}

function verify(cookieVal) {
  if (!cookieVal || cookieVal.indexOf('.') < 0) return null;
  const [body, mac] = cookieVal.split('.');
  const want = crypto.createHmac('sha256', sessionSecret).update(body).digest('base64url');
  const a = Buffer.from(mac || '');
  const b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch (e) { return null; }
}

function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

function requireSession(req, res, next) {
  const sess = verify(parseCookies(req).slu2dash);
  if (!sess) return res.status(401).json({ error: 'Not signed in' });
  req.session = sess;
  next();
}

app.post('/login', (req, res) => {
  const given = String((req.body && req.body.password) || '');
  const a = Buffer.from(given);
  const b = Buffer.from(operatorPassword);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) return res.status(401).json({ error: 'Wrong password' });
  const cookie = sign({ exp: Date.now() + SESSION_TTL_MS });
  res.setHeader('Set-Cookie',
    'slu2dash=' + cookie + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + Math.floor(SESSION_TTL_MS / 1000));
  res.json({ ok: true });
});

app.post('/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'slu2dash=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/session', requireSession, (req, res) => res.json({ ok: true, exp: req.session.exp }));

/* ------------------------------------------------------- provisioning proxy */

async function provision(method, p, body) {
  const opts = {
    method,
    headers: { 'Authorization': 'Bearer ' + provisionToken, 'Content-Type': 'application/json' }
  };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const r = await fetch(PROVISION_URL + p, opts);
  const text = await r.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { raw: text }; }
  return { status: r.status, data };
}

function proxy(method, p) {
  return async (req, res) => {
    try {
      const hasBody = method !== 'GET' && method !== 'HEAD';
      const out = await provision(method, p(req), hasBody ? (req.body || {}) : undefined);
      res.status(out.status).json(out.data);
    } catch (e) {
      res.status(502).json({ error: 'Provisioning service unreachable', detail: String(e.message || e) });
    }
  };
}

const idOk = (id) => /^[A-Za-z0-9._-]{1,80}$/.test(id);
app.param('id', (req, res, next, id) => (idOk(id) ? next() : res.status(400).json({ error: 'Invalid agent id' })));

app.get('/api/agents', requireSession, proxy('GET', () => '/agents'));
app.get('/api/agent/:id', requireSession, proxy('GET', (r) => '/agent/' + r.params.id));
app.post('/api/agents/provision', requireSession, proxy('POST', () => '/provision-agent'));
app.post('/api/agents/destroy', requireSession, proxy('POST', () => '/destroy-agent'));

app.get('/api/agent/:id/soul', requireSession, proxy('GET', (r) => '/agent/' + r.params.id + '/soul'));
app.post('/api/agent/:id/soul', requireSession, proxy('POST', (r) => '/agent/' + r.params.id + '/soul'));

app.post('/api/agent/:id/tokens', requireSession, proxy('POST', (r) => '/agent/' + r.params.id + '/tokens'));
app.post('/api/agent/:id/gateway', requireSession, proxy('POST', (r) => '/agent/' + r.params.id + '/gateway'));
app.post('/api/agent/:id/reload', requireSession, proxy('POST', (r) => '/agent/' + r.params.id + '/reload'));

app.get('/api/agent/:id/channels', requireSession, proxy('GET', (r) => '/agent/' + r.params.id + '/channels'));
app.get('/api/agent/:id/channels/status', requireSession, proxy('GET', (r) => '/agent/' + r.params.id + '/channels/status'));
app.get('/api/agent/:id/channels/whatsapp/qr', requireSession, proxy('GET', (r) => '/agent/' + r.params.id + '/channels/whatsapp/qr'));
app.post('/api/agent/:id/channels/:kind', requireSession, proxy('POST', (r) => '/agent/' + r.params.id + '/channels/' + r.params.kind));
app.post('/api/agent/:id/channels/:kind/remove', requireSession, proxy('POST', (r) => '/agent/' + r.params.id + '/channels/' + r.params.kind + '/remove'));

app.post('/api/agent/:id/chat', requireSession, proxy('POST', (r) => '/agent/' + r.params.id + '/chat'));

app.get('/health', (req, res) => res.json({ ok: true, service: 'slu2-dashboard' }));

app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));

app.listen(PORT, BIND, () => console.log('slu2-dashboard listening on ' + BIND + ':' + PORT + ' -> ' + PROVISION_URL));
