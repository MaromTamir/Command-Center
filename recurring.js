/**
 * Recurring-charge detection (pure functions, no I/O).
 *
 * detectRecurring(transactions, todayStr) → array of "series", one per repeating charge:
 *   { id, name, kind: 'subscription'|'bill'|'other', subCategory, interval, perYear,
 *     amount (latest), avgAmount, firstDate, lastDate, nextDate, count, active,
 *     priceHistory: [{date, amount}], increase: {from, to, pct, date} | null, accountIds }
 *
 * Input transactions use Plaid's shape: { date:'YYYY-MM-DD', amount (positive = money out),
 * name, merchant_name, category:[], pending, account_id }.
 */
'use strict';

const DAY = 86400000;
const toDate = s => new Date(s + 'T00:00:00Z');
const fmt = d => d.toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((toDate(b) - toDate(a)) / DAY);
const addDaysStr = (s, n) => fmt(new Date(toDate(s).getTime() + n * DAY));
function addMonthsStr(s, m) {
  const d = toDate(s);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + m);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return fmt(d);
}
const median = arr => {
  const a = [...arr].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};

const INTERVALS = [
  { name: 'weekly',    days: 7,    tol: 2,  perYear: 52, step: s => addDaysStr(s, 7) },
  { name: 'biweekly',  days: 14,   tol: 2,  perYear: 26, step: s => addDaysStr(s, 14) },
  { name: 'monthly',   days: 30.4, tol: 4,  perYear: 12, step: s => addMonthsStr(s, 1) },
  { name: 'quarterly', days: 91,   tol: 7,  perYear: 4,  step: s => addMonthsStr(s, 3) },
  { name: 'yearly',    days: 365,  tol: 10, perYear: 1,  step: s => addMonthsStr(s, 12) },
];

/* ── Merchant normalisation ───────────────────────────── */
const STOP = new Set(['pos', 'debit', 'card', 'purchase', 'payment', 'pmt', 'recurring', 'online', 'inc', 'llc',
  'ltd', 'corp', 'com', 'www', 'ach', 'autopay', 'auto', 'pay', 'the', 'sq', 'tst', 'checkcard', 'visa', 'mc',
  'withdrawal', 'bill']);
function normalize(raw) {
  const toks = String(raw || '').toLowerCase()
    .replace(/[*#]/g, ' ').replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter(t => t && !STOP.has(t) && !/\d{3,}/.test(t));
  return toks.slice(0, 3).join(' ');
}

/* ── Classification ───────────────────────────────────── */
const SUB_KEYWORDS = [
  ['streaming', /netflix|hulu|disney|hbo|\bmax\b|paramount|peacock|crunchyroll|youtube|prime video|apple tv|discovery|starz|showtime|fubo|sling|curiosity/],
  ['music',     /spotify|apple music|pandora|tidal|sirius|audible|deezer|amazon music/],
  ['software',  /icloud|google one|google storage|dropbox|adobe|microsoft|office 365|github|notion|openai|chatgpt|anthropic|claude|1password|bitwarden|lastpass|nordvpn|expressvpn|canva|zoom|slack|evernote|figma|cloudflare|namecheap|godaddy|squarespace|wix|digitalocean|heroku/],
  ['news',      /nytimes|new york times|wsj|wall street|washington post|economist|medium|substack|patreon/],
  ['fitness',   /gym|fitness|peloton|equinox|ymca|crossfit|orangetheory|strava|myfitnesspal|headspace|calm|noom|weight watchers/],
  ['gaming',    /xbox|playstation|psn|nintendo|steam|twitch|ea play|ubisoft|blizzard|discord/],
  ['other',     /amazon prime|prime membership/],
];
const BILL_RE = /rent|apartment|mortgage|hoa|insurance|geico|progressive|state farm|allstate|electric|power|energy|utilit|water|sewer|waste|internet|comcast|xfinity|spectrum|verizon|t mobile|tmobile|at t|att|mint mobile|cricket|loan|student/;

function classify(text, catStr) {
  for (const [cat, re] of SUB_KEYWORDS) if (re.test(text)) return { kind: 'subscription', subCategory: cat };
  if (/subscription|digital purchase|streaming|music|gyms? and fitness/.test(catStr)) {
    return { kind: 'subscription', subCategory: /gym|fitness/.test(catStr) ? 'fitness' : 'other' };
  }
  if (BILL_RE.test(text) || /rent|utilities|insurance|mortgage|loan|telecommunication/.test(catStr)) {
    return { kind: 'bill', subCategory: null };
  }
  return { kind: 'other', subCategory: null };
}

/* ── Clustering & analysis ────────────────────────────── */
// Same merchant can have several subscriptions at different prices: chain amounts within ±30%.
function clusterByAmount(items) {
  const clusters = [];
  for (const it of items) {
    let best = null, bd = Infinity;
    for (const c of clusters) {
      const last = c[c.length - 1].amount;
      const rel = Math.abs(it.amount - last) / last;
      if (rel <= 0.3 && rel < bd) { best = c; bd = rel; }
    }
    if (best) best.push(it); else clusters.push([it]);
  }
  return clusters;
}

function priceSteps(cl) {
  const steps = [{ date: cl[0].ds, amount: cl[0].amount }];
  for (let i = 1; i < cl.length; i++) {
    const cur = steps[steps.length - 1].amount;
    const a = cl[i].amount;
    if (Math.abs(a - cur) / cur > 0.01 && Math.abs(a - cur) >= 0.10) {
      const last = i === cl.length - 1;
      const confirmed = !last && Math.abs(cl[i + 1].amount - a) / a <= 0.01;   // ignore one-off blips
      if (last || confirmed) steps.push({ date: cl[i].ds, amount: a });
    }
  }
  return steps;
}

function analyze(cl, today) {
  const n = cl.length;
  if (n < 2) return null;
  const gaps = [];
  for (let i = 1; i < n; i++) gaps.push(daysBetween(cl[i - 1].ds, cl[i].ds));
  const med = median(gaps);
  const iv = INTERVALS.find(v => Math.abs(med - v.days) <= v.tol);
  if (!iv) return null;
  if (n < (iv.name === 'yearly' ? 2 : 3)) return null;
  const okGaps = gaps.filter(g => Math.abs(g - iv.days) <= iv.tol).length;
  if (okGaps / gaps.length < 0.7) return null;
  const amts = cl.map(c => c.amount);
  if (Math.max(...amts) / Math.min(...amts) > 2) return null;

  const first = cl[0], last = cl[n - 1];
  const steps = priceSteps(cl);
  let increase = null;
  if (steps.length > 1) {
    const a = steps[steps.length - 2], b = steps[steps.length - 1];
    if (b.amount > a.amount) increase = { from: a.amount, to: b.amount, pct: (b.amount / a.amount - 1) * 100, date: b.date };
  }
  const active = daysBetween(last.ds, today) <= iv.days * 1.6;
  let nextDate = null;
  if (active) {
    nextDate = iv.step(last.ds);
    for (let g = 0; g < 400 && nextDate < today; g++) nextDate = iv.step(nextDate);
  }
  // display name = most common merchant/name in the cluster
  const counts = new Map();
  cl.forEach(c => counts.set(c.name, (counts.get(c.name) || 0) + 1));
  const name = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const catStr = cl.map(c => c.cat).find(Boolean) || '';
  const text = (cl.map(c => c.name + ' ' + c.raw).join(' ') + ' ' + normalize(name)).toLowerCase().replace(/[*#]/g, ' ');
  const cls = classify(text, catStr);
  return {
    name, kind: cls.kind, subCategory: cls.subCategory,
    interval: iv.name, perYear: iv.perYear,
    amount: last.amount, avgAmount: amts.reduce((s, x) => s + x, 0) / n,
    firstDate: first.ds, lastDate: last.ds, nextDate, count: n, active,
    priceHistory: steps, increase,
    accountIds: [...new Set(cl.map(c => c.account).filter(Boolean))],
  };
}

function detectRecurring(txns, todayStr) {
  const today = todayStr || fmt(new Date());
  const byKey = new Map();
  for (const t of txns || []) {
    if (t.pending) continue;
    const amount = Number(t.amount);
    if (!(amount > 0) || !t.date) continue;
    const name = String(t.merchant_name || t.name || '').trim();
    const key = normalize(name);
    if (!key) continue;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push({ ds: t.date, amount, name, raw: String(t.name || ''), cat: (t.category || []).join(' ').toLowerCase(), account: t.account_id });
  }
  const out = [];
  for (const [key, list] of byKey) {
    list.sort((a, b) => (a.ds < b.ds ? -1 : a.ds > b.ds ? 1 : 0));
    const found = [];
    for (const cl of clusterByAmount(list)) {
      const s = analyze(cl, today);
      if (s) { found.push(s); continue; }
      // A fixed-price subscription can hide among random purchases at the same merchant (e.g. Amazon).
      const exact = new Map();
      cl.forEach(it => { const k = it.amount.toFixed(2); if (!exact.has(k)) exact.set(k, []); exact.get(k).push(it); });
      for (const g of exact.values()) {
        if (g.length >= 3) { const s2 = analyze(g, today); if (s2) found.push(s2); }
      }
    }
    found.forEach(s => { s.id = found.length > 1 ? `${key}:${s.interval}:${Math.round(s.avgAmount)}` : key; out.push(s); });
  }
  return out.sort((a, b) => b.amount * b.perYear - a.amount * a.perYear);
}

module.exports = { detectRecurring, normalize, classify };
