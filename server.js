/**
 * Command Center — NAS Server  (multi-user + SimpleFIN + stocks edition)
 *
 * Users are defined via env vars in docker-compose.yml:
 *   CC_USER1_NAME     (default: "tebby")
 *   CC_PASSWORD       password for user 1 (admin, all tabs)
 *   CC_USER2_NAME     username for second user  (optional)
 *   CC_USER2_PASSWORD password for second user  (optional)
 *   CC_USER2_TABS     comma-separated tab IDs   (default: "dash,pf")
 *                     valid IDs: dash, pf, tracker, nut, gas, svc
 *
 * Bank/credit card data via SimpleFIN Bridge (no env vars needed — each user pastes
 * their own Setup Token in the app).
 *
 * Each user's data is stored in /data/cc_data_{username}.json
 * SimpleFIN access URL + cached data in /data/cc_simplefin_{username}.json (server-only)
 *
 * Endpoints:
 *   GET  /health                      → liveness check (no auth)
 *   POST /api/login                   → {username, password} → {token, username, tabs}
 *   POST /api/logout                  → invalidate token
 *   GET  /api/whoami                  → {username, tabs}
 *   GET  /api/data                    → user's data JSON
 *   POST /api/data                    → save user's data JSON
 *   POST /api/simplefin/claim         → {setup_token} → store access URL
 *   GET  /api/simplefin/accounts      → cached balances (?refresh=1 to update)
 *   GET  /api/simplefin/transactions  → cached transactions
 *   POST /api/simplefin/account-kind  → override asset/liability
 *   DELETE /api/simplefin             → unlink
 *   GET  /api/stocks?symbols=...      → live stock/crypto prices via Yahoo Finance
 */

const express = require('express');
const crypto  = require('crypto');
const fs      = require('fs');
const path    = require('path');

const app      = express();
const PORT     = 3000;
const DATA_DIR = '/data';
const PUBLIC   = '/public';

/* ── Build user list from env vars ──────────────────── */
const USERS = [];

// User 1 — always present (admin)
const u1name = (process.env.CC_USER1_NAME || 'tebby').toLowerCase();
const u1pass = process.env.CC_PASSWORD || '';
if (u1pass) {
  USERS.push({ name: u1name, password: u1pass, tabs: 'all' });
} else {
  console.warn('⚠  CC_PASSWORD not set — login disabled');
}

// User 2 — optional
const u2name = (process.env.CC_USER2_NAME || '').toLowerCase();
const u2pass = process.env.CC_USER2_PASSWORD || '';
const u2tabs = process.env.CC_USER2_TABS || 'dash,pf';
if (u2name && u2pass) {
  USERS.push({ name: u2name, password: u2pass, tabs: u2tabs });
  console.log(`✓ User 2: ${u2name} (tabs: ${u2tabs})`);
}

/* ── Session store: token → {username, tabs} ─────────── */
const sessions = new Map();

function getUserDataFile(username) {
  return path.join(DATA_DIR, `cc_data_${username}.json`);
}

/* ── Middleware ─────────────────────────────────────── */
app.use(express.json({ limit: '10mb' }));
app.use(express.static(PUBLIC));

function auth(req, res, next) {
  const token = req.headers['x-session-token'];
  if (token && sessions.has(token)) {
    req.session = sessions.get(token);
    return next();
  }
  console.warn(`[${new Date().toISOString()}] Unauthorized from ${req.ip}`);
  return res.status(401).json({ error: 'Unauthorized' });
}

/* ── Public routes ──────────────────────────────────── */

app.get('/health', (_req, res) => {
  res.json({ ok: true, time: new Date().toISOString(), users: USERS.map(u => u.name) });
});

app.post('/api/login', (req, res) => {
  if (USERS.length === 0) {
    return res.status(503).json({ error: 'No users configured. Set CC_PASSWORD in docker-compose.yml.' });
  }
  const { username = '', password = '' } = req.body || {};
  const user = USERS.find(u => u.name === username.toLowerCase() && u.password === password);
  if (!user) {
    console.warn(`[${new Date().toISOString()}] Failed login: "${username}" from ${req.ip}`);
    return res.status(401).json({ error: 'Incorrect username or password' });
  }
  if (sessions.size >= 20) {
    sessions.delete(sessions.keys().next().value);
  }
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { username: user.name, tabs: user.tabs });
  console.log(`[${new Date().toISOString()}] Login: ${user.name} from ${req.ip}`);
  res.json({ token, username: user.name, tabs: user.tabs });
});

app.post('/api/logout', (req, res) => {
  const token = req.headers['x-session-token'];
  if (token) sessions.delete(token);
  res.json({ ok: true });
});

/* ── Protected routes — data ────────────────────────── */

app.get('/api/whoami', auth, (req, res) => {
  res.json({ username: req.session.username, tabs: req.session.tabs });
});

app.get('/api/data', auth, (req, res) => {
  try {
    const file = getUserDataFile(req.session.username);
    if (fs.existsSync(file)) {
      res.json(JSON.parse(fs.readFileSync(file, 'utf8')));
    } else {
      res.json(null);
    }
  } catch (e) {
    console.error('GET /api/data error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/data', auth, (req, res) => {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const file = getUserDataFile(req.session.username);
    const tmp  = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(req.body));
    fs.renameSync(tmp, file);
    console.log(`[${new Date().toISOString()}] Saved: ${req.session.username} (${JSON.stringify(req.body).length} bytes)`);
    res.json({ ok: true });
  } catch (e) {
    console.error('POST /api/data error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

/* ── SimpleFIN (bank & credit card data) ────────────── */
// Flow: user pastes Setup Token → we claim an Access URL (credential, stored server-side only)
// → GET {accessUrl}/accounts?version=2. Limit ≈ 24 requests/day, so everything is cached.
const SF_CACHE_TTL  = 4 * 3600 * 1000;   // auto-refresh when cache older than 4h
const SF_MIN_GAP    = 15 * 60 * 1000;    // never hit upstream more than once per 15 min
const SF_HOST_OK    = h => h === 'simplefin.org' || h.endsWith('.simplefin.org');

function sfFile(username) { return path.join(DATA_DIR, `cc_simplefin_${username}.json`); }
function sfRead(username) {
  try { const f = sfFile(username); if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {}
  return null;
}
function sfWrite(username, data) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const f = sfFile(username), tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, f);
}
function sfGuessKind(name, balance) {
  if (/credit|card|visa|mastercard|amex|discover|loan|mortgage|line of credit/i.test(name || '')) return 'liability';
  return 'asset';
}
// Public view of the cache — never includes the access URL
function sfView(c) {
  if (!c) return { linked: false, accounts: [], errlist: [] };
  const accounts = (c.accounts || []).map(a => ({
    ...a, kind: (c.kinds && c.kinds[a.id]) || sfGuessKind(a.name, a.balance),
  }));
  return { linked: true, accounts, errlist: c.errlist || [], lastFetch: c.lastFetch || null, linkedAt: c.linkedAt };
}

async function sfFetchUpstream(username, c) {
  const u = new URL(c.accessUrl);
  const auth = 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
  u.username = ''; u.password = '';
  const nowSec = Math.floor(Date.now() / 1000);
  const days = c.lastFetch ? 35 : 90;                         // 30d + 5d overlap; first pull = max 90d window
  const qs = new URLSearchParams({ version: '2', 'start-date': String(nowSec - days * 86400), 'end-date': String(nowSec + 86400), pending: '1' });
  c.lastAttempt = Date.now();
  const r = await fetch(`${u.origin}${u.pathname.replace(/\/$/, '')}/accounts?${qs}`, {
    headers: { Authorization: auth }, signal: AbortSignal.timeout(30000),
  });
  if (r.status === 403 || r.status === 401) throw new Error('SimpleFIN access was disabled — generate a new Setup Token');
  if (!r.ok) throw new Error(`SimpleFIN returned ${r.status}`);
  const data = await r.json();
  const conns = {};
  (data.connections || []).forEach(x => { conns[x.conn_id] = x.name; });
  const oldTx = c.transactions || {};
  const accounts = (data.accounts || []).map(a => {
    for (const t of (a.transactions || [])) {
      oldTx[`${a.id}:${t.id}`] = {
        id: t.id, account_id: a.id, account_name: a.name,
        posted: t.posted, amount: parseFloat(t.amount), description: t.description, pending: !!t.pending,
      };
    }
    return {
      id: a.id, name: a.name, currency: a.currency,
      institution: (a.org && (a.org.name || a.org.domain)) || conns[a.conn_id] || 'Bank',
      balance: parseFloat(a.balance), available: a['available-balance'] != null ? parseFloat(a['available-balance']) : null,
      balanceDate: a['balance-date'],
    };
  });
  // keep ~1 year of history in cache
  const cutoff = nowSec - 365 * 86400;
  Object.keys(oldTx).forEach(k => { if (oldTx[k].posted && oldTx[k].posted < cutoff) delete oldTx[k]; });
  c.accounts = accounts;
  c.transactions = oldTx;
  c.errlist = data.errlist || (data.errors || []).map(m => ({ msg: m }));
  c.lastFetch = Date.now();
  sfWrite(username, c);
  return c;
}

// 1. Claim a Setup Token (one-time) → store Access URL
app.post('/api/simplefin/claim', auth, async (req, res) => {
  const raw = String((req.body || {}).setup_token || '').trim().replace(/\s+/g, '');
  if (!raw) return res.status(400).json({ error: 'Paste your SimpleFIN Setup Token' });
  try {
    let claimUrl;
    try { claimUrl = new URL(Buffer.from(raw, 'base64').toString('utf8').trim()); }
    catch (e) { return res.status(400).json({ error: 'That does not look like a Setup Token' }); }
    if (claimUrl.protocol !== 'https:' || !SF_HOST_OK(claimUrl.hostname)) {
      return res.status(400).json({ error: 'Setup Token must point to a simplefin.org server' });
    }
    const r = await fetch(claimUrl.href, { method: 'POST', headers: { 'Content-Length': '0' }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) return res.status(400).json({ error: `Token could not be claimed (${r.status}). It may already be used — generate a new one.` });
    const accessUrl = (await r.text()).trim();
    const au = new URL(accessUrl);
    if (au.protocol !== 'https:' || !SF_HOST_OK(au.hostname) || !au.username) throw new Error('Unexpected response from SimpleFIN');
    const cache = { accessUrl, linkedAt: new Date().toISOString(), kinds: {}, transactions: {}, accounts: [], errlist: [] };
    sfWrite(req.session.username, cache);
    console.log(`[${new Date().toISOString()}] SimpleFIN linked: ${req.session.username} (${au.hostname})`);
    try { await sfFetchUpstream(req.session.username, cache); } catch (e) { console.warn('SimpleFIN first fetch:', e.message); }
    res.json(sfView(sfRead(req.session.username)));
  } catch (e) {
    console.error('SimpleFIN claim error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// 2. Accounts (served from cache; ?refresh=1 asks upstream if allowed)
app.get('/api/simplefin/accounts', auth, async (req, res) => {
  const user = req.session.username;
  let c = sfRead(user);
  if (!c) return res.json(sfView(null));
  const age = Date.now() - (c.lastFetch || 0);
  const gap = Date.now() - (c.lastAttempt || 0);
  const wantRefresh = req.query.refresh === '1' || age > SF_CACHE_TTL;
  let note = null;
  if (wantRefresh && gap > SF_MIN_GAP) {
    try { c = await sfFetchUpstream(user, c); }
    catch (e) { console.error('SimpleFIN fetch error:', e.message); note = e.message; sfWrite(user, c); }
  } else if (wantRefresh) {
    note = 'Using cached data (SimpleFIN allows about 24 updates per day)';
  }
  res.json({ ...sfView(c), note });
});

// 3. Transactions from cache
app.get('/api/simplefin/transactions', auth, (req, res) => {
  const c = sfRead(req.session.username);
  if (!c) return res.json([]);
  const inst = {};
  (c.accounts || []).forEach(a => { inst[a.id] = a.institution; });
  const list = Object.values(c.transactions || {})
    .map(t => ({ ...t, institution: inst[t.account_id] || '' }))
    .sort((a, b) => b.posted - a.posted)
    .slice(0, 150);
  res.json(list);
});

// 4. Override an account's asset/liability classification
app.post('/api/simplefin/account-kind', auth, (req, res) => {
  const { account_id, kind } = req.body || {};
  const c = sfRead(req.session.username);
  if (!c || !account_id || !['asset', 'liability'].includes(kind)) return res.status(400).json({ error: 'Bad request' });
  c.kinds = c.kinds || {}; c.kinds[account_id] = kind;
  sfWrite(req.session.username, c);
  res.json({ ok: true });
});

// 5. Unlink
app.delete('/api/simplefin', auth, (req, res) => {
  try { fs.unlinkSync(sfFile(req.session.username)); } catch (e) {}
  console.log(`[${new Date().toISOString()}] SimpleFIN unlinked: ${req.session.username}`);
  res.json({ ok: true });
});

/* ── Protected routes — Stock prices ────────────────── */

// Live stock/crypto prices via Yahoo Finance (no API key required)
app.get('/api/stocks', auth, async (req, res) => {
  const symbols = (req.query.symbols || '')
    .split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  if (!symbols.length) return res.json({});
  try {
    const url = `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(symbols.join(','))}&fields=regularMarketPrice,regularMarketChange,regularMarketChangePercent,shortName,currency`;
    const r = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CommandCenter/1.0)' },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) throw new Error(`Yahoo Finance returned ${r.status}`);
    const data = await r.json();
    const result = {};
    (data?.quoteResponse?.result || []).forEach(q => {
      result[q.symbol] = {
        price:     q.regularMarketPrice   ?? null,
        change:    q.regularMarketChange  ?? 0,
        changePct: q.regularMarketChangePercent ?? 0,
        name:      q.shortName ?? q.symbol,
        currency:  q.currency  ?? 'USD',
      };
    });
    res.json(result);
  } catch (e) {
    console.error('Stock price error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

/* ── PWA fallback ───────────────────────────────────── */
app.get('*', (_req, res) => {
  const idx = path.join(PUBLIC, 'index.html');
  fs.existsSync(idx) ? res.sendFile(idx) : res.status(404).send('Copy index.html to the app/ folder on your NAS.');
});

/* ── Start ──────────────────────────────────────────── */
app.listen(PORT, '0.0.0.0', () => {
  console.log(`✓ Command Center running on port ${PORT}`);
  console.log(`  Users: ${USERS.map(u => `${u.name} (${u.tabs})`).join(', ') || 'none configured'}`);
  console.log(`  Data:  ${DATA_DIR}/cc_data_{username}.json`);
});
