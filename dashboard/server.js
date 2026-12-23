'use strict';
const express = require('express');
const crypto = require('crypto');
const { Pool } = require('pg');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '64kb' }));

const PORT = process.env.PORT || 10000;
const PASSWORD = process.env.DASH_PASSWORD || '';
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const TZ = 'Australia/Perth';

const pool = new Pool({
  connectionString: (process.env.DATABASE_URL || '').split('?')[0],
  ssl: { rejectUnauthorized: false },
  max: 4,
  idleTimeoutMillis: 20000,
  connectionTimeoutMillis: 10000,
  statement_timeout: 20000,
  query_timeout: 20000,
});
pool.on('error', (e) => console.error('pool error:', e.message));

/* ------------------------------------------------------------------ auth */
const SESSION_DAYS = 180;
function sign(exp) {
  return crypto.createHmac('sha256', SECRET).update(String(exp)).digest('base64url');
}
function makeToken() {
  const exp = Date.now() + 1000 * 60 * 60 * 24 * SESSION_DAYS;
  return exp + '.' + sign(exp);
}
function setSession(res) {
  res.setHeader('Set-Cookie',
    `sid=${makeToken()}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * SESSION_DAYS}`);
}

/* Password: a scrypt hash in the database once changed, otherwise the
   DASH_PASSWORD environment variable. */
function hashPw(pw, salt) {
  return new Promise((ok, no) =>
    crypto.scrypt(pw, salt, 64, (e, dk) => (e ? no(e) : ok(dk.toString('hex')))));
}
async function storedAuth() {
  try {
    const r = await pool.query(`SELECT value FROM dash_settings WHERE key='auth'`);
    return (r.rows[0] && r.rows[0].value) || null;
  } catch { return null; }
}
function sameSecret(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
async function checkPw(given) {
  const a = await storedAuth();
  if (a && a.hash && a.salt) return sameSecret(await hashPw(given, a.salt), a.hash);
  if (!PASSWORD) return false;
  return sameSecret(given, PASSWORD);
}
function validToken(tok) {
  if (!tok || typeof tok !== 'string') return false;
  const i = tok.indexOf('.');
  if (i < 0) return false;
  const exp = Number(tok.slice(0, i));
  const mac = tok.slice(i + 1);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const want = sign(exp);
  if (mac.length !== want.length) return false;
  return crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want));
}
function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const j = part.indexOf('=');
    if (j < 0) continue;
    if (part.slice(0, j).trim() === name) return decodeURIComponent(part.slice(j + 1));
  }
  return null;
}
function authed(req) { return validToken(readCookie(req, 'sid')); }
function requireAuth(req, res, next) {
  if (!authed(req)) return res.status(401).json({ error: 'unauthorised' });
  setSession(res); // sliding expiry — using it keeps you signed in
  next();
}

const attempts = new Map();
function throttled(ip) {
  const now = Date.now();
  const a = attempts.get(ip);
  if (!a) return false;
  if (now - a.at > 15 * 60 * 1000) { attempts.delete(ip); return false; }
  return a.n >= 8;
}
function noteAttempt(ip, ok) {
  if (ok) { attempts.delete(ip); return; }
  const a = attempts.get(ip) || { n: 0, at: Date.now() };
  a.n += 1; a.at = Date.now();
  attempts.set(ip, a);
}

app.post('/api/login', async (req, res) => {
  const ip = req.ip || 'x';
  if (throttled(ip)) return res.status(429).json({ error: 'Too many attempts. Wait 15 minutes.' });
  const given = String((req.body && req.body.password) || '');
  let ok = false;
  try { ok = await checkPw(given); } catch { ok = false; }
  noteAttempt(ip, ok);
  if (!ok) return res.status(401).json({ error: 'Wrong password.' });
  setSession(res);
  res.json({ ok: true });
});

app.post('/api/password', requireAuth, async (req, res) => {
  const cur = String((req.body && req.body.current) || '');
  const next = String((req.body && req.body.next) || '');
  if (next.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  let ok = false;
  try { ok = await checkPw(cur); } catch { ok = false; }
  if (!ok) return res.status(401).json({ error: 'Current password is wrong.' });
  try {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = await hashPw(next, salt);
    await pool.query(
      `INSERT INTO dash_settings (key, value, updated_at) VALUES ('auth', $1::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = now()`,
      [JSON.stringify({ hash, salt })]);
    setSession(res); // keep this device signed in
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: 'Could not save the new password.', message: e.message });
  }
});
app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
});
app.get('/api/me', (req, res) => {
  res.json({
    authed: authed(req),
    meta: Boolean(process.env.META_TOKEN && process.env.META_AD_ACCOUNT),
    stripe: Boolean(process.env.STRIPE_KEY),
  });
});

/* ----------------------------------------------------------------- dates */
const DATE = /^\d{4}-\d{2}-\d{2}$/;
function range(req) {
  const from = DATE.test(req.query.from) ? req.query.from : today();
  const to = DATE.test(req.query.to) ? req.query.to : today();
  return from <= to ? { from, to } : { from: to, to: from };
}
function today() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date());
}

/* ------------------------------------------------------------- neon data */
const LIVE = "COALESCE(status,'') NOT IN ('cancelled','refunded')";
const PERTH = (c) => `(${c}::timestamptz AT TIME ZONE 'Australia/Perth')`;

app.get('/api/summary', requireAuth, async (req, res) => {
  const { from, to } = range(req);
  try {
    const daily = await pool.query(
      `WITH o AS (
         SELECT id, revenue_aud, ${PERTH('created_at')}::date AS d
         FROM orders WHERE ${LIVE} AND ${PERTH('created_at')}::date BETWEEN $1::date AND $2::date
       ), i AS (
         SELECT o.d, o.id, MAX(o.revenue_aud) AS rev,
           COALESCE(SUM(oi.quantity) FILTER (WHERE p.product_type='fragrance' OR p.product_type IS NULL),0) AS bottles,
           COALESCE(SUM(oi.quantity) FILTER (WHERE p.product_type='miniature'),0) AS minis
         FROM o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         LEFT JOIN products p ON p.id = oi.product_id
         GROUP BY o.d, o.id
       )
       SELECT d::text AS day, COUNT(*)::int AS orders,
              ROUND(SUM(rev)::numeric,2)::float8 AS revenue,
              SUM(bottles)::int AS bottles, SUM(minis)::int AS minis
       FROM i GROUP BY d ORDER BY d`, [from, to]);

    const utm = await pool.query(
      `SELECT COALESCE(NULLIF(utm_content,''),'(direct)') AS uc,
              COUNT(*)::int AS orders, ROUND(SUM(revenue_aud)::numeric,2)::float8 AS revenue
       FROM orders WHERE ${LIVE} AND ${PERTH('created_at')}::date BETWEEN $1::date AND $2::date
       GROUP BY 1 ORDER BY revenue DESC`, [from, to]);

    const carts = await pool.query(
      `SELECT
        (SELECT COUNT(*)::int FROM abandoned_carts WHERE ${PERTH('created_at')}::date BETWEEN $1::date AND $2::date) AS carts,
        (SELECT COUNT(*)::int FROM checkout_drafts WHERE ${PERTH('created_at')}::date BETWEEN $1::date AND $2::date) AS drafts,
        (SELECT COUNT(*)::int FROM payment_attempt_failures WHERE ${PERTH('created_at')}::date BETWEEN $1::date AND $2::date) AS fails`,
      [from, to]);

    const products = await pool.query(
      `SELECT p.name, p.product_type, SUM(oi.quantity)::int AS qty
       FROM orders o
       JOIN order_items oi ON oi.order_id = o.id
       JOIN products p ON p.id = oi.product_id
       WHERE COALESCE(o.status,'') NOT IN ('cancelled','refunded')
         AND ${PERTH('o.created_at')}::date BETWEEN $1::date AND $2::date
       GROUP BY 1,2 ORDER BY qty DESC LIMIT 15`, [from, to]);

    res.json({
      from, to, today: today(),
      daily: daily.rows, utm: utm.rows,
      carts: carts.rows[0] || null, products: products.rows,
    });
  } catch (e) {
    res.status(502).json({ error: 'database', message: e.message });
  }
});

/* ------------------------------------------------- first order (for "All time") */
app.get('/api/first', requireAuth, async (_req, res) => {
  try {
    const r = await pool.query(`SELECT MIN(${PERTH('created_at')}::date)::text AS first FROM orders WHERE ${LIVE}`);
    res.json({ first: (r.rows[0] && r.rows[0].first) || null });
  } catch (e) { res.status(502).json({ error: 'database', message: e.message }); }
});

/* ------------------------------------------------------------------ meta */
const ACT = {
  purchase: ['omni_purchase', 'purchase', 'offsite_conversion.fb_pixel_purchase'],
  lpv: ['omni_landing_page_view', 'landing_page_view'],
  atc: ['omni_add_to_cart', 'add_to_cart', 'offsite_conversion.fb_pixel_add_to_cart'],
  ic: ['omni_initiated_checkout', 'initiate_checkout', 'offsite_conversion.fb_pixel_initiate_checkout'],
};
function pick(list, names) {
  if (!Array.isArray(list)) return 0;
  for (const n of names) {
    const hit = list.find((a) => a.action_type === n);
    if (hit) return Number(hit.value) || 0;
  }
  return 0;
}

/* Only these campaigns count as ad spend: "Testing — Hook ABO — Jul 2026" and "Retargeting — ABO — Nov 2026".
   Override with META_CAMPAIGNS (comma-separated campaign ids) on Render if they change. */
const META_CAMPAIGNS = (process.env.META_CAMPAIGNS || '120249337694560245,120251354735670245').split(',').map((x) => x.trim()).filter(Boolean);
const campaignFilter = () => JSON.stringify([{ field: 'campaign.id', operator: 'IN', value: META_CAMPAIGNS }]);

app.get('/api/meta', requireAuth, async (req, res) => {
  const token = process.env.META_TOKEN;
  const acct = process.env.META_AD_ACCOUNT;
  if (!token || !acct) return res.json({ available: false, reason: 'not_configured' });
  const { from, to } = range(req);
  const id = acct.startsWith('act_') ? acct : 'act_' + acct;
  const url = `https://graph.facebook.com/v21.0/${id}/insights?` + new URLSearchParams({
    level: 'ad',
    fields: 'ad_id,ad_name,adset_name,spend,impressions,clicks,ctr,cpm,actions,action_values,cost_per_action_type',
    filtering: campaignFilter(),
    time_range: JSON.stringify({ since: from, until: to }),
    limit: '300',
    access_token: token,
  });
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(25000) });
    const j = await r.json();
    if (j.error) {
      return res.json({ available: false, reason: 'api_error', message: j.error.message || 'Meta rejected the request' });
    }
    const ads = (j.data || []).map((d) => ({
      id: d.ad_id,
      name: d.ad_name,
      adset: d.adset_name,
      spend: Number(d.spend) || 0,
      impressions: Number(d.impressions) || 0,
      clicks: Number(d.clicks) || 0,
      ctr: Number(d.ctr) || 0,
      cpm: Number(d.cpm) || 0,
      purchases: pick(d.actions, ACT.purchase),
      lpv: pick(d.actions, ACT.lpv),
      atc: pick(d.actions, ACT.atc),
      ic: pick(d.actions, ACT.ic),
      revenue: pick(d.action_values, ACT.purchase),
    })).filter((a) => a.spend > 0);
    res.json({ available: true, ads });
  } catch (e) {
    res.json({ available: false, reason: 'unreachable', message: e.message });
  }
});

/* ------------------------------------------------------ one day, by hour */
// Orders for a single day and the day before it, bucketed by Perth hour, so the
// dashboard can draw today against yesterday. Ad spend by hour comes from Meta's
// hourly breakdown when it is connected; if not, that part is simply left out.
app.get('/api/hourly', requireAuth, async (req, res) => {
  const day = DATE.test(req.query.day) ? req.query.day : today();
  const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - 1);
  const prev = d.toISOString().slice(0, 10);
  try {
    const q = await pool.query(
      `WITH o AS (
         SELECT id, revenue_aud, ${PERTH('created_at')} AS ts
         FROM orders WHERE ${LIVE} AND ${PERTH('created_at')}::date BETWEEN $1::date AND $2::date
       ), i AS (
         SELECT o.ts::date AS d, EXTRACT(HOUR FROM o.ts)::int AS h, o.id, MAX(o.revenue_aud) AS rev,
           COALESCE(SUM(oi.quantity) FILTER (WHERE p.product_type='fragrance' OR p.product_type IS NULL),0) AS bottles,
           COALESCE(SUM(oi.quantity) FILTER (WHERE p.product_type='miniature'),0) AS minis
         FROM o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         LEFT JOIN products p ON p.id = oi.product_id
         GROUP BY o.ts::date, EXTRACT(HOUR FROM o.ts), o.id
       )
       SELECT d::text AS day, h, COUNT(*)::int AS orders,
              ROUND(SUM(rev)::numeric,2)::float8 AS revenue,
              SUM(bottles)::int AS bottles, SUM(minis)::int AS minis
       FROM i GROUP BY d, h ORDER BY d, h`, [prev, day]);
    const out = { day, prev, rows: q.rows, adspend: { available: false } };
    const token = process.env.META_TOKEN, acct = process.env.META_AD_ACCOUNT;
    if (token && acct) {
      try {
        const id = acct.startsWith('act_') ? acct : 'act_' + acct;
        const r = await fetch(`https://graph.facebook.com/v21.0/${id}/insights?` + new URLSearchParams({
          level: 'campaign', fields: 'campaign_id,spend', filtering: campaignFilter(),
          breakdowns: 'hourly_stats_aggregated_by_advertiser_time_zone',
          time_range: JSON.stringify({ since: prev, until: day }), time_increment: '1', limit: '200',
          access_token: token,
        }), { signal: AbortSignal.timeout(20000) });
        const j = await r.json();
        if (!j.error) {
          const hours = {};
          (j.data || []).forEach((x) => {
            const h = parseInt(String(x.hourly_stats_aggregated_by_advertiser_time_zone || '').slice(0, 2), 10);
            if (!x.date_start || !(h >= 0 && h < 24) || !META_CAMPAIGNS.includes(String(x.campaign_id))) return;
            (hours[x.date_start] = hours[x.date_start] || new Array(24).fill(0))[h] += Number(x.spend) || 0;
          });
          out.adspend = { available: true, hours };
        }
      } catch (e) { /* hourly spend is optional */ }
    }
    res.json(out);
  } catch (e) { res.status(502).json({ error: 'database', message: e.message }); }
});

/* ------------------------------------------------------- ad spend by day */
app.get('/api/adspend', requireAuth, async (req, res) => {
  const token = process.env.META_TOKEN;
  const acct = process.env.META_AD_ACCOUNT;
  if (!token || !acct) return res.json({ available: false, reason: 'not_configured' });
  const { from, to } = range(req);
  const id = acct.startsWith('act_') ? acct : 'act_' + acct;
  const url = `https://graph.facebook.com/v21.0/${id}/insights?` + new URLSearchParams({
    level: 'campaign',
    fields: 'campaign_id,spend',
    filtering: campaignFilter(),
    time_range: JSON.stringify({ since: from, until: to }),
    time_increment: '1',
    limit: '500',
    access_token: token,
  });
  try {
    const days = {};
    let next = url;
    for (let page = 0; next && page < 12; page++) { // follow Meta's paging so long ranges are not cut short
      let j = null;
      for (let attempt = 0; attempt < 3; attempt++) { // Meta blips now and then: try again before giving up
        try { j = await (await fetch(next, { signal: AbortSignal.timeout(25000) })).json(); } catch (e) { j = { error: { message: e.message } }; }
        if (!j.error) break;
        await new Promise((ok) => setTimeout(ok, 700 * (attempt + 1)));
      }
      if (j.error) { console.error('adspend: Meta said', j.error.message); return res.json({ available: false, reason: 'api_error', message: j.error.message }); }
      (j.data || []).forEach((d) => { if (d.date_start && META_CAMPAIGNS.includes(String(d.campaign_id))) days[d.date_start] = (days[d.date_start] || 0) + (Number(d.spend) || 0); });
      next = j.paging && j.paging.next ? j.paging.next : null;
    }
    res.json({ available: true, days, campaigns: META_CAMPAIGNS.length });
  } catch (e) {
    console.error('adspend failed', e.message);
    res.json({ available: false, reason: 'unreachable', message: e.message });
  }
});

/* ---------------------------------------------------------------- stripe */
app.get('/api/stripe', requireAuth, async (req, res) => {
  const key = process.env.STRIPE_KEY;
  if (!key) return res.json({ available: false, reason: 'not_configured' });
  try {
    const r = await fetch('https://api.stripe.com/v1/payouts?limit=40', {
      headers: { Authorization: 'Bearer ' + key },
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json();
    if (j.error) return res.json({ available: false, reason: 'api_error', message: j.error.message });
    res.json({
      available: true,
      payouts: (j.data || []).map((p) => ({ id: p.id, arrival: p.arrival_date, amount: p.amount / 100, status: p.status })),
    });
  } catch (e) {
    res.json({ available: false, reason: 'unreachable', message: e.message });
  }
});

/* Exact breakdown of ONE payout: every charge, fee and refund Stripe put in it. */
app.get('/api/stripe/payout', requireAuth, async (req, res) => {
  const key = process.env.STRIPE_KEY, id = String(req.query.id || '');
  if (!key) return res.json({ available: false, reason: 'not_configured' });
  if (!/^po_[A-Za-z0-9]+$/.test(id)) return res.status(400).json({ error: 'bad_id' });
  try {
    const t = { gross: 0, fees: 0, refunds: 0, other: 0, net: 0, count: 0 };
    let after = '';
    for (let page = 0; page < 20; page++) {
      const r = await fetch('https://api.stripe.com/v1/balance_transactions?payout=' + id + '&limit=100' + after, {
        headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(20000),
      });
      const j = await r.json();
      if (j.error) return res.json({ available: false, reason: 'api_error', message: j.error.message });
      for (const b of j.data || []) {
        if (b.type === 'payout') continue; // the payout line itself
        t.count++; t.net += b.net / 100; t.fees += b.fee / 100;
        if (b.type === 'charge' || b.type === 'payment') t.gross += b.amount / 100;
        else if (b.type === 'refund' || b.type === 'payment_refund') t.refunds += b.amount / 100;
        else t.other += b.amount / 100;
      }
      if (!j.has_more || !j.data.length) break;
      after = '&starting_after=' + j.data[j.data.length - 1].id;
    }
    res.json({ available: true, id, gross: t.gross, fees: t.fees, refunds: t.refunds, other: t.other, net: t.net, count: t.count });
  } catch (e) { res.json({ available: false, reason: 'unreachable', message: e.message }); }
});

/* -------------------------------------------------------------- settings */
app.get('/api/settings', requireAuth, async (req, res) => {
  try {
    const r = await pool.query(`SELECT value FROM dash_settings WHERE key='dashboard'`);
    res.json((r.rows[0] && r.rows[0].value) || {});
  } catch (e) { res.status(502).json({ error: 'database', message: e.message }); }
});
app.put('/api/settings', requireAuth, async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const clean = {};
  for (const k of ['carBalance', 'manualAdSpend', 'stockUnits']) {
    if (body[k] != null && Number.isFinite(Number(body[k]))) clean[k] = Number(body[k]);
  }
  // The day carBalance was last set. The dashboard adds each payout's personal-fund
  // share on top of it from that day on, so the fund grows by itself.
  if (/^\d{4}-\d{2}-\d{2}$/.test(body.carBalanceAsOf || '')) clean.carBalanceAsOf = body.carBalanceAsOf;
  // Per-day actual supplier invoices and manual adjustments, keyed by trading date.
  for (const k of ['supplierActual', 'adjust', 'payoutActual']) {
    if (body[k] && typeof body[k] === 'object' && !Array.isArray(body[k])) {
      const map = {};
      for (const [d, v] of Object.entries(body[k]).slice(0, 400)) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Number(v))) map[d] = Number(v);
      }
      clean[k] = map; // an empty map is allowed, so clearing the last entry sticks
    }
  }
  // Stripe rolling reserve, as a percentage of each payout.
  if (body.reserveRate != null && Number.isFinite(Number(body.reserveRate)) && Number(body.reserveRate) >= 0 && Number(body.reserveRate) <= 100) clean.reserveRate = Number(body.reserveRate);
  // Personal fund split into buckets (tax, savings...): up to 8 named percentages.
  if (Array.isArray(body.personalSplit)) {
    const list = body.personalSplit.slice(0, 8).map((b) => ({ name: String((b && b.name) || '').trim().slice(0, 24), pct: Number(b && b.pct) }))
      .filter((b) => b.name && Number.isFinite(b.pct) && b.pct >= 0 && b.pct <= 100);
    if (list.reduce((a, b) => a + b.pct, 0) <= 100.0001) clean.personalSplit = list;
  }
  // Allocation splits: a switch date plus car/stock percentages either side of it.
  if (body.alloc && typeof body.alloc === 'object' && !Array.isArray(body.alloc)) {
    const a = body.alloc, out = {};
    if (/^\d{4}-\d{2}-\d{2}$/.test(a.switchDate || '')) out.switchDate = a.switchDate;
    for (const side of ['before', 'after']) {
      const s = a[side];
      if (s && typeof s === 'object') {
        const car = Number(s.car), stock = Number(s.stock);
        if (Number.isFinite(car) && Number.isFinite(stock) &&
            car >= 0 && stock >= 0 && car + stock <= 100) out[side] = { car, stock };
      }
    }
    if (out.switchDate && out.before && out.after) clean.alloc = out;
  }
  try {
    const r = await pool.query(
      `INSERT INTO dash_settings (key, value, updated_at) VALUES ('dashboard', $1::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = dash_settings.value || $1::jsonb, updated_at = now()
       RETURNING value`, [JSON.stringify(clean)]);
    res.json(r.rows[0].value);
  } catch (e) { res.status(502).json({ error: 'database', message: e.message }); }
});

app.get('/api/health', (_req, res) => res.json({ ok: true }));

/* MCP server — lets Claude and ChatGPT read the same numbers this dashboard
   shows, with the same constants. Auth is its own bearer token (MCP_TOKEN),
   separate from the dashboard password. Read-only. */
require('./mcp')(app, pool);

app.use(express.static(__dirname + '/public', {
  setHeaders(res, path) {
    if (path.endsWith('sw.js')) res.setHeader('Cache-Control', 'no-cache');
  },
}));
app.get('*', (_req, res) => res.sendFile(__dirname + '/public/index.html'));

app.listen(PORT, () => console.log('listening on ' + PORT));
