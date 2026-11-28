/**
 * Command Center — NAS Server
 * Runs on your UGREEN NAS in Docker.
 *
 * Endpoints:
 *   GET  /              → serves index.html (the app)
 *   GET  /health        → liveness check (no auth)
 *   POST /api/login     → validate password, return session token
 *   POST /api/logout    → invalidate session token
 *   GET  /api/data      → return saved data JSON  (requires valid session)
 *   POST /api/data      → save data JSON           (requires valid session)
 *
 * Credentials are set via env vars in docker-compose.yml — never in the app.
 */

const express = require('express');
const crypto  = require('crypto');
const fs      = require('fs');
const path    = require('path');

const app       = express();
const PORT      = 3000;
const DATA_DIR  = '/data';
const DATA_FILE = path.join(DATA_DIR, 'cc_data.json');
const PUBLIC    = '/public';
const SECRET    = process.env.CC_SECRET   || 'changeme';   // legacy API key
const PASSWORD  = process.env.CC_PASSWORD || '';            // web login password

// In-memory session store — tokens cleared on container restart (forces re-login)
const sessions = new Set();

/* ── Middleware ─────────────────────────────────────── */
app.use(express.json({ limit: '10mb' }));
app.use(express.static(PUBLIC));

// Auth: accepts either a session token (web login) or the API key (legacy)
function auth(req, res, next) {
  const sessionToken = req.headers['x-session-token'];
  const apiKey       = req.headers['x-api-key'];

  if (sessionToken && sessions.has(sessionToken)) return next();
  if (apiKey && apiKey === SECRET) return next();

  console.warn(`[${new Date().toISOString()}] Unauthorized from ${req.ip}`);
  return res.status(401).json({ error: 'Unauthorized' });
}

/* ── Auth routes (no auth required) ────────────────── */

app.get('/health', (_req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

app.post('/api/login', (req, res) => {
  if (!PASSWORD) {
    return res.status(503).json({
      error: 'No password set. Add CC_PASSWORD to docker-compose.yml and restart.'
    });
  }
  const { password } = req.body || {};
  if (!password || password !== PASSWORD) {
    console.warn(`[${new Date().toISOString()}] Failed login attempt from ${req.ip}`);
    return res.status(401).json({ error: 'Incorrect password' });
  }
  // Limit active sessions to 20 (prevents memory leak)
  if (sessions.size >= 20) {
    const first = sessions.values().next().value;
    sessions.delete(first);
  }
  const token = crypto.randomBytes(32).toString('hex');
  sessions.add(token);
  console.log(`[${new Date().toISOString()}] Login success from ${req.ip}`);
  res.json({ token });
});

app.post('/api/logout', (req, res) => {
  const token = req.headers['x-session-token'];
  if (token) sessions.delete(token);
  res.json({ ok: true });
});

/* ── Protected routes ───────────────────────────────── */

app.get('/api/data', auth, (req, res) => {
  try {
    if (fs.existsSync(DATA_FILE)) {
      res.json(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
    } else {
      res.json(null);
    }
  } catch (e) {
    console.error('GET error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/data', auth, (req, res) => {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(req.body));
    fs.renameSync(tmp, DATA_FILE);
    console.log(`[${new Date().toISOString()}] Data saved (${JSON.stringify(req.body).length} bytes)`);
    res.json({ ok: true });
  } catch (e) {
    console.error('POST error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Fallback → serve index.html (PWA deep links)
app.get('*', (_req, res) => {
  const idx = path.join(PUBLIC, 'index.html');
  if (fs.existsSync(idx)) {
    res.sendFile(idx);
  } else {
    res.status(404).send('Copy index.html to the app/ folder on your NAS.');
  }
});

/* ── Start ──────────────────────────────────────────── */
app.listen(PORT, '0.0.0.0', () => {
  console.log(`✓ Command Center running on port ${PORT}`);
  console.log(`  Login: ${PASSWORD ? 'password set ✓' : '⚠ CC_PASSWORD not set — login disabled'}`);
  console.log(`  Data:  ${DATA_FILE}`);
});
