/**
 * Command Center — NAS Server  (multi-user + Plaid + stocks edition)
 *
 * Users are defined via env vars in docker-compose.yml:
 *   CC_USER1_NAME     (default: "tebby")
 *   CC_PASSWORD       password for user 1 (admin, all tabs)
 *   CC_USER2_NAME     username for second user  (optional)
 *   CC_USER2_PASSWORD password for second user  (optional)
 *   CC_USER2_TABS     comma-separated tab IDs   (default: "dash,pf")
 *                     valid IDs: dash, pf, tracker, nut, gas, svc
 *
 * Plaid (bank/credit card) integration:
 *   PLAID_CLIENT_ID   from dashboard.plaid.com
 *   PLAID_SECRET      from dashboard.plaid.com (sandbox or production secret)
 *   PLAID_ENV         sandbox | production  (default: sandbox)
 *
 * Each user's data is stored in /data/cc_data_{username}.json
 * Plaid access tokens stored in /data/cc_plaid_{username}.json (server-only)
 *
 * Endpoints:
 *   GET  /health                      → liveness check (no auth)
 *   POST /api/login                   → {username, password} → {token, username, tabs}
 *   POST /api/logout                  → invalidate token
 *   GET  /api/whoami                  → {username, tabs}
 *   GET  /api/data                    → user's data JSON
 *   POST /api/data                    → save user's data JSON
 *   POST /api/plaid/link-token        → create Plaid Link token
 *   POST /api/plaid/exchange-token    → exchange public_token → store access_token
 *   GET  /api/plaid/accounts          → balances from all linked institutions
 *   GET  /api/plaid/transactions      → last 30 days transactions
 *   DELETE /api/plaid/institution/:id → unlink an institution
 *   GET  /api/recurring               → detected recurring charges (?refresh=1)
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

/* ── Plaid (bank & credit card data) ────────────────── */
let plaidClient = null;
const PLAID_ENV = process.env.PLAID_ENV || 'sandbox';

try {
  const { Configuration, PlaidApi, PlaidEnvironments } = require('plaid');
  const clientId = process.env.PLAID_CLIENT_ID || '';
  const secret   = process.env.PLAID_SECRET || '';
  if (clientId && secret && !clientId.startsWith('your_')) {
    if (!PlaidEnvironments[PLAID_ENV]) throw new Error(`PLAID_ENV must be sandbox or production (got "${PLAID_ENV}")`);
    const cfg = new Configuration({
      basePath: PlaidEnvironments[PLAID_ENV],
      baseOptions: { headers: { 'PLAID-CLIENT-ID': clientId, 'PLAID-SECRET': secret } },
    });
    plaidClient = new PlaidApi(cfg);
    console.log(`✓ Plaid configured (${PLAID_ENV})`);
  } else {
    console.warn('⚠  PLAID_CLIENT_ID/PLAID_SECRET not set — Plaid disabled');
  }
} catch (e) {
  console.warn('⚠  Plaid setup failed:', e.message);
}

function getPlaidTokenFile(username) {
  return path.join(DATA_DIR, `cc_plaid_${username}.json`);
}
function readPlaidTokens(username) {
  try {
    const f = getPlaidTokenFile(username);
    if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) {}
  return { institutions: [] };
}
function writePlaidTokens(username, data) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const f = getPlaidTokenFile(username);
  const tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, f);
}
const plaidErr = e => e.response?.data?.error_message || e.response?.data?.error_code || e.message;

// 1. Create a Link token (the client uses it to open Plaid Link)
app.post('/api/plaid/link-token', auth, async (req, res) => {
  if (!plaidClient) return res.status(503).json({ error: 'Plaid not configured. Add PLAID_CLIENT_ID and PLAID_SECRET to docker-compose.yml.' });
  try {
    const r = await plaidClient.linkTokenCreate({
      user: { client_user_id: req.session.username },
      client_name: 'Command Center',
      products: ['transactions'],
      transactions: { days_requested: 730 },   // 24 months of history (better recurring-charge detection)
      country_codes: ['US'],
      language: 'en',
    });
    res.json({ link_token: r.data.link_token });
  } catch (e) {
    console.error('Plaid link-token error:', plaidErr(e));
    res.status(500).json({ error: plaidErr(e) });
  }
});

// 2. Exchange public_token for access_token (stored server-side only)
app.post('/api/plaid/exchange-token', auth, async (req, res) => {
  if (!plaidClient) return res.status(503).json({ error: 'Plaid not configured' });
  const { public_token, institution } = req.body || {};
  if (!public_token) return res.status(400).json({ error: 'Missing public_token' });
  try {
    const ex = await plaidClient.itemPublicTokenExchange({ public_token });
    const { access_token, item_id } = ex.data;
    const acct = await plaidClient.accountsGet({ access_token });
    const tokens = readPlaidTokens(req.session.username);
    tokens.institutions = tokens.institutions.filter(i => i.item_id !== item_id);
    tokens.institutions.push({
      access_token, item_id,
      institution_name: institution?.name || 'Bank',
      institution_id: institution?.institution_id || '',
      linked_at: new Date().toISOString(),
    });
    writePlaidTokens(req.session.username, tokens);
    console.log(`[${new Date().toISOString()}] Plaid linked: ${req.session.username} → ${institution?.name}`);
    res.json({ item_id, institution_name: institution?.name, accounts: acct.data.accounts });
  } catch (e) {
    console.error('Plaid exchange error:', plaidErr(e));
    res.status(500).json({ error: plaidErr(e) });
  }
});

// 3. Balances for every linked institution
app.get('/api/plaid/accounts', auth, async (req, res) => {
  if (!plaidClient) return res.status(503).json({ error: 'Plaid not configured' });
  const tokens = readPlaidTokens(req.session.username);
  if (!tokens.institutions.length) return res.json([]);
  const results = await Promise.all(tokens.institutions.map(async inst => {
    try {
      const r = await plaidClient.accountsBalanceGet({ access_token: inst.access_token }).catch(() => plaidClient.accountsGet({ access_token: inst.access_token }));
      return { item_id: inst.item_id, institution_name: inst.institution_name, institution_id: inst.institution_id, linked_at: inst.linked_at, accounts: r.data.accounts };
    } catch (e) {
      return { item_id: inst.item_id, institution_name: inst.institution_name, error: e.response?.data?.error_code || e.message };
    }
  }));
  res.json(results);
});

// 4. Last 30 days of transactions
app.get('/api/plaid/transactions', auth, async (req, res) => {
  if (!plaidClient) return res.status(503).json({ error: 'Plaid not configured' });
  const tokens = readPlaidTokens(req.session.username);
  const { item_id } = req.query;
  const insts = item_id ? tokens.institutions.filter(i => i.item_id === item_id) : tokens.institutions;
  if (!insts.length) return res.json([]);
  const end   = new Date().toISOString().slice(0, 10);
  const start = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const all = [];
  await Promise.all(insts.map(async inst => {
    try {
      const r = await plaidClient.transactionsGet({
        access_token: inst.access_token, start_date: start, end_date: end, options: { count: 100 },
      });
      r.data.transactions.forEach(t => all.push({ ...t, institution_name: inst.institution_name }));
    } catch (e) { console.warn('Plaid transactions:', inst.institution_name, plaidErr(e)); }
  }));
  all.sort((a, b) => new Date(b.date) - new Date(a.date));
  res.json(all.slice(0, 150));
});

// 5. Unlink an institution
app.delete('/api/plaid/institution/:itemId', auth, async (req, res) => {
  const { itemId } = req.params;
  const tokens = readPlaidTokens(req.session.username);
  const inst = tokens.institutions.find(i => i.item_id === itemId);
  if (inst && plaidClient) { try { await plaidClient.itemRemove({ access_token: inst.access_token }); } catch (e) {} }
  tokens.institutions = tokens.institutions.filter(i => i.item_id !== itemId);
  writePlaidTokens(req.session.username, tokens);
  console.log(`[${new Date().toISOString()}] Plaid unlinked: ${req.session.username} → ${itemId}`);
  res.json({ ok: true });
});

/* ── Recurring charges (subscriptions / bills) ──────── */
const { detectRecurring } = require('./recurring');
const REC_TTL = 24 * 3600 * 1000;     // refresh at most daily
const REC_MIN_GAP = 10 * 60 * 1000;   // never faster than every 10 min
const recFile = u => path.join(DATA_DIR, `cc_recurring_${u}.json`);
function recRead(u) { try { const f = recFile(u); if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {} return null; }
function recWrite(u, d) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const f = recFile(u), tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(d)); fs.renameSync(tmp, f);
}
const recInflight = new Map();

// Pull up to 24 months of history per institution (paginated) and detect repeating charges
async function recRefresh(username) {
  if (!plaidClient) return { series: [], note: 'Plaid not configured' };
  const tokens = readPlaidTokens(username);
  if (!tokens.institutions.length) return { series: [], note: 'No linked accounts' };
  const end = new Date().toISOString().slice(0, 10);
  const start = new Date(Date.now() - 730 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const all = [];
  const notes = [];
  for (const inst of tokens.institutions) {
    try {
      let offset = 0, total = Infinity;
      while (offset < total && offset < 5000) {
        const r = await plaidClient.transactionsGet({
          access_token: inst.access_token, start_date: start, end_date: end, options: { count: 500, offset },
        });
        total = r.data.total_transactions;
        all.push(...r.data.transactions);
        if (!r.data.transactions.length) break;
        offset += r.data.transactions.length;
      }
    } catch (e) { notes.push(`${inst.institution_name}: ${plaidErr(e)}`); }
  }
  const prev = recRead(username) || {};
  const out = {
    series: detectRecurring(all, end), lastRun: Date.now(), lastAttempt: Date.now(),
    txnCount: all.length, earliest: all.reduce((m, t) => (!m || t.date < m ? t.date : m), null),
    note: notes.join('; ') || null,
  };
  if (!all.length && prev.series && notes.length) { out.series = prev.series; out.lastRun = prev.lastRun; }   // keep old results if the bank call failed
  recWrite(username, out);
  return out;
}
function recRefreshOnce(username) {
  if (!recInflight.has(username)) recInflight.set(username, recRefresh(username).finally(() => recInflight.delete(username)));
  return recInflight.get(username);
}

app.get('/api/recurring', auth, async (req, res) => {
  const user = req.session.username;
  let c = recRead(user);
  const age = Date.now() - ((c && c.lastRun) || 0);
  const gap = Date.now() - ((c && c.lastAttempt) || 0);
  const want = req.query.refresh === '1' || !c || age > REC_TTL;
  try {
    if (want && gap > REC_MIN_GAP) c = await recRefreshOnce(user);
    else if (want && req.query.refresh === '1') c = Object.assign({}, c, { note: 'Using recent results (refresh limited to every 10 minutes)' });
    res.json(c || { series: [], note: plaidClient ? 'No data yet' : 'Plaid not configured' });
  } catch (e) {
    console.error('Recurring error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Nightly-ish background refresh so results are ready when you open the app
setTimeout(function recTick() {
  (async () => {
    if (plaidClient) for (const u of USERS) {
      const c = recRead(u.name);
      if (readPlaidTokens(u.name).institutions.length && (!c || Date.now() - (c.lastRun || 0) > REC_TTL)) {
        try { await recRefreshOnce(u.name); console.log(`[${new Date().toISOString()}] Recurring refreshed: ${u.name}`); } catch (e) {}
      }
    }
  })().finally(() => setTimeout(recTick, 6 * 3600 * 1000 + Math.floor(Math.random() * 600000)));
}, 60 * 1000);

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
  console.log(`  Plaid: ${plaidClient ? PLAID_ENV : 'disabled'}`);
});
