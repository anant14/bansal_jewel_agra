'use strict';

const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');
const config = require('../config');
const logger = require('../utils/logger');
const db = require('./db');
const sec = require('./security');
const { MODULES, byKey, PARTY_KINDS, num } = require('./modules');
const { buildWorkbook } = require('./xlsx');
const passkeys = require('./passkeys');

const router = express.Router();

const IDLE_MS = 15 * 60 * 1000;
const MAX_SESSION_MS = 12 * 60 * 60 * 1000;

/* ───────────────────────── hardening ───────────────────────── */

router.use((req, res, next) => {
  // Never cache, never index, never leak this address via Referer.
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.set('Referrer-Policy', 'no-referrer');
  next();
});

router.use(
  session({
    store: new PgSession({ pool: db.pool, tableName: 'erp_sessions', createTableIfMissing: true }),
    name: 'bj_erp_sid',
    secret: crypto.createHmac('sha256', process.env.ERP_ENCRYPTION_KEY || 'missing').update('erp-session').digest('hex'),
    resave: false,
    saveUninitialized: false,
    rolling: true, // idle timeout: every request pushes expiry out by IDLE_MS
    cookie: {
      httpOnly: true,
      secure: config.isProd,
      sameSite: 'strict',
      path: process.env.ERP_PATH,
      maxAge: IDLE_MS,
    },
  })
);

// CSRF: a per-session token that every form posts back.
router.use((req, res, next) => {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
  res.locals.csrf = req.session.csrf;
  res.locals.base = req.baseUrl;
  res.locals.fmt = FMT;
  res.locals.nav = NAV;
  res.locals.path = req.path;
  res.locals.stockOpen = false;
  if (req.method === 'POST' && !sec.safeEqual(req.body && req.body._csrf, req.session.csrf)) {
    return res.status(403).send('Form expired — go back, refresh the page and try again.');
  }
  next();
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  skipSuccessfulRequests: true, // only failed attempts count towards the limit
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => res.status(429).render('erp/login', { page: { title: 'ERP' }, error: 'Too many attempts. Wait 15 minutes and try again.', needsSetup: false }),
});

function isAuthed(req) {
  const s = req.session;
  return Boolean(s && s.erpAuthed && Date.now() - (s.erpAuthAt || 0) < MAX_SESSION_MS);
}

function requireAuth(req, res, next) {
  if (isAuthed(req)) return next();
  return res.redirect(`${req.baseUrl}/login`);
}

/* ───────────────────────── formatting ───────────────────────── */

const FMT = {
  date: (v) => {
    if (!v) return '';
    const [y, m, d] = String(v).slice(0, 10).split('-');
    return d ? `${d}/${m}/${y}` : String(v);
  },
  weight: (v) => (v === null || v === undefined || v === '' ? '' : Number(v).toLocaleString('en-IN', { minimumFractionDigits: 3, maximumFractionDigits: 3 })),
  signedWeight: (v) => (v === null || v === undefined ? '' : `${v > 0 ? '+' : ''}${FMT.weight(v)}`),
  money: (v) => (v === null || v === undefined || v === '' ? '' : `₹${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`),
  int: (v) => (v === null || v === undefined || v === '' ? '' : Number(v).toLocaleString('en-IN')),
  time: (v) => (v ? new Date(v).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) : ''),
};

const NAV = [
  { href: '/', label: 'Dashboard' },
  { href: '/m/daily', label: 'Daily Activity' },
  { href: '/approvals', label: 'Approval (Salesmen)' },
  { href: '/m/staff_sales', label: 'Staff Sales' },
  { href: '/m/client_orders', label: 'Client Orders' },
  { href: '/m/factory_orders', label: 'Factory Orders' },
  { href: '/m/repairs', label: 'Repairs' },
  { href: '/stock', label: 'Stock', locked: true },
  { href: '/m/boxes', label: 'Box Weights', locked: true },
  { href: '/m/rent', label: 'Rent Received' },
  { href: '/m/rates', label: 'Vendor Rates' },
  { href: '/m/parties', label: 'Contacts' },
  { href: '/activity', label: 'Change Log' },
  { href: '/settings', label: 'Settings' },
];

/* ─────────────────────── setup & login ─────────────────────── */

async function authRow() {
  return db.one('SELECT * FROM erp_auth WHERE id = 1');
}

router.get('/login', async (req, res, next) => {
  try {
    if (isAuthed(req)) return res.redirect(`${req.baseUrl}/`);
    if (!(await authRow())) return res.redirect(`${req.baseUrl}/setup`);
    res.render('erp/login', { page: { title: 'ERP' }, error: null, needsSetup: false, hasPasskeys: (await passkeys.count()) > 0 });
  } catch (err) {
    next(err);
  }
});

router.post('/login', authLimiter, async (req, res, next) => {
  try {
    const auth = await authRow();
    if (!auth) return res.redirect(`${req.baseUrl}/setup`);
    const fail = async (why) => {
      await sec.audit(req, 'login_failed', null, null, { why });
      res.status(401).render('erp/login', { page: { title: 'ERP' }, error: 'Wrong password or code.', needsSetup: false });
    };

    if (!(await bcrypt.compare(String(req.body.password || ''), auth.password_hash))) return fail('password');

    const code = String(req.body.code || '').trim();
    let method = 'totp';
    if (/^\d{6}$/.test(code.replace(/\s/g, ''))) {
      const counter = sec.verifyTotp(sec.decrypt(auth.totp_secret_enc), code);
      if (counter === null || counter <= Number(auth.totp_last_counter)) return fail('totp');
      await db.query('UPDATE erp_auth SET totp_last_counter = $1 WHERE id = 1', [counter]);
    } else {
      // One-time recovery code (if the phone is lost).
      method = 'recovery';
      const hashes = auth.recovery_hashes || [];
      const norm = sec.normaliseRecovery(code);
      let idx = -1;
      for (let i = 0; i < hashes.length && norm.length === 10; i++) {
        if (await bcrypt.compare(norm, hashes[i])) { idx = i; break; }
      }
      if (idx === -1) return fail('recovery');
      hashes.splice(idx, 1);
      await db.query('UPDATE erp_auth SET recovery_hashes = $1 WHERE id = 1', [JSON.stringify(hashes)]);
    }

    req.session.regenerate(async (err) => {
      if (err) return next(err);
      req.session.erpAuthed = true;
      req.session.erpAuthAt = Date.now();
      await db.query('UPDATE erp_auth SET last_login_at = now() WHERE id = 1');
      await sec.audit(req, 'login', null, null, { method });
      res.redirect(`${req.baseUrl}/`);
    });
  } catch (err) {
    next(err);
  }
});

router.post('/logout', (req, res) => {
  sec.audit(req, 'logout');
  req.session.destroy(() => {
    res.clearCookie('bj_erp_sid', { path: process.env.ERP_PATH });
    res.redirect(`${req.baseUrl}/login`);
  });
});

// One-time setup: needs ERP_SETUP_KEY (from the server's environment), then a
// password and an authenticator app. Disabled for good once completed.
router.get('/setup', async (req, res, next) => {
  try {
    if (await authRow()) return res.redirect(`${req.baseUrl}/login`);
    res.render('erp/setup', { page: { title: 'ERP setup' }, error: null, step: 'password' });
  } catch (err) {
    next(err);
  }
});

router.post('/setup', authLimiter, async (req, res, next) => {
  try {
    if (await authRow()) return res.redirect(`${req.baseUrl}/login`);
    const render = (error) => res.status(400).render('erp/setup', { page: { title: 'ERP setup' }, error, step: 'password' });
    if (!process.env.ERP_SETUP_KEY || !sec.safeEqual(req.body.setupKey, process.env.ERP_SETUP_KEY)) {
      await sec.audit(req, 'setup_failed', null, null, { why: 'setup key' });
      return render('Setup key is not correct.');
    }
    const pw = String(req.body.password || '');
    if (pw.length < 10) return render('Use a password of at least 10 characters.');
    if (pw !== String(req.body.confirm || '')) return render('The two passwords do not match.');

    req.session.setupHash = await bcrypt.hash(pw, 12);
    req.session.setupSecret = sec.newTotpSecret();
    const qr = await QRCode.toDataURL(sec.otpauthUrl(req.session.setupSecret), { margin: 1, width: 220 });
    res.render('erp/setup', { page: { title: 'ERP setup' }, error: null, step: 'totp', qr, secret: req.session.setupSecret });
  } catch (err) {
    next(err);
  }
});

router.post('/setup/confirm', authLimiter, async (req, res, next) => {
  try {
    if (await authRow()) return res.redirect(`${req.baseUrl}/login`);
    const { setupHash, setupSecret } = req.session;
    if (!setupHash || !setupSecret) return res.redirect(`${req.baseUrl}/setup`);
    const counter = sec.verifyTotp(setupSecret, req.body.code);
    if (counter === null) {
      const qr = await QRCode.toDataURL(sec.otpauthUrl(setupSecret), { margin: 1, width: 220 });
      return res.status(400).render('erp/setup', { page: { title: 'ERP setup' }, error: 'That code did not match — check the phone clock and try the newest code.', step: 'totp', qr, secret: setupSecret });
    }
    const codes = sec.newRecoveryCodes();
    await db.query(
      'INSERT INTO erp_auth (id, password_hash, totp_secret_enc, totp_last_counter, recovery_hashes) VALUES (1, $1, $2, $3, $4)',
      [setupHash, sec.encrypt(setupSecret), counter, JSON.stringify(await sec.hashRecoveryCodes(codes))]
    );
    await sec.audit(req, 'setup_completed');
    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.erpAuthed = true;
      req.session.erpAuthAt = Date.now();
      res.render('erp/setup', { page: { title: 'ERP setup' }, error: null, step: 'done', codes, csrf: req.session.csrf || (req.session.csrf = crypto.randomBytes(24).toString('hex')) });
    });
  } catch (err) {
    next(err);
  }
});

/* ─────────── face / fingerprint (passkey) login and stock unlock ─────────── */

// JSON answers for the passkey buttons (they run in the page, not as forms).
const jsonFail = (res, status, error) => res.status(status).json({ ok: false, error });

router.post('/passkey/auth/options', authLimiter, async (req, res, next) => {
  try {
    if (!(await passkeys.count())) return jsonFail(res, 400, 'No face / fingerprint login is set up yet. Add this device under Settings first.');
    res.json({ ok: true, options: await passkeys.authenticationOptions(req) });
  } catch (err) {
    next(err);
  }
});

// mode "login" signs in; mode "stock" (already logged in) opens the stock lock.
router.post('/passkey/auth/verify', authLimiter, async (req, res, next) => {
  const mode = req.body.mode === 'stock' ? 'stock' : 'login';
  try {
    if (mode === 'stock' && !isAuthed(req)) return jsonFail(res, 401, 'Please log in first.');
    let pk;
    try {
      pk = await passkeys.verifyAuthentication(req, req.body.response);
    } catch (err) {
      await sec.audit(req, mode === 'stock' ? 'stock_unlock_failed' : 'login_failed', null, null, { why: 'passkey', detail: String(err.message).slice(0, 200) });
      return jsonFail(res, 401, err.message || 'Face / fingerprint check failed.');
    }
    if (mode === 'stock') {
      const back = String(req.body.back || '/stock');
      req.session.stockUnlockedAt = Date.now();
      await sec.audit(req, 'stock_unlocked', null, null, { method: 'passkey', device: pk.name });
      return req.session.save((err) => (err ? next(err) : res.json({ ok: true, redirect: req.baseUrl + (STOCK_PATHS.test(back) ? back : '/stock') })));
    }
    req.session.regenerate(async (err) => {
      if (err) return next(err);
      req.session.erpAuthed = true;
      req.session.erpAuthAt = Date.now();
      await db.query('UPDATE erp_auth SET last_login_at = now() WHERE id = 1');
      await sec.audit(req, 'login', null, null, { method: 'passkey', device: pk.name });
      req.session.save((e) => (e ? next(e) : res.json({ ok: true, redirect: `${req.baseUrl}/` })));
    });
  } catch (err) {
    next(err);
  }
});

/* ───────────────── everything below needs a login ───────────────── */

router.use(requireAuth);

// Adding a device needs the password and a fresh authenticator code, so a
// left-open session can't quietly add someone else's face.
router.post('/passkey/register/options', authLimiter, async (req, res, next) => {
  try {
    const why = await confirmIdentity(req);
    if (why) {
      await sec.audit(req, 'passkey_add_failed', null, null, { why });
      return jsonFail(res, 401, why);
    }
    res.json({ ok: true, options: await passkeys.registrationOptions(req) });
  } catch (err) {
    next(err);
  }
});

router.post('/passkey/register/verify', async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim().slice(0, 60) || 'My device';
    let row;
    try {
      row = await passkeys.verifyRegistration(req, req.body.response, name);
    } catch (err) {
      return jsonFail(res, 400, err.code === '23505' ? 'This device is already added.' : err.message || 'Could not add this device.');
    }
    await sec.audit(req, 'passkey_added', 'passkey', Number(row.id), { name: row.name });
    res.json({ ok: true, redirect: `${req.baseUrl}/settings?saved=1` });
  } catch (err) {
    next(err);
  }
});

router.post('/settings/passkeys/:id(\\d+)/delete', async (req, res, next) => {
  try {
    const row = await db.one('DELETE FROM erp_passkeys WHERE id = $1 RETURNING id, name', [req.params.id]);
    if (row) await sec.audit(req, 'passkey_removed', 'passkey', Number(row.id), { name: row.name });
    res.redirect(`${req.baseUrl}/settings?saved=1`);
  } catch (err) {
    next(err);
  }
});

/* ─────────── stock lock: a fresh authenticator code to open ─────────── */

// Stock checks, box weights, the item list and the Excel download show the
// full stock, so they need the authenticator code again (even when logged
// in) and lock themselves after 10 minutes.
const STOCK_UNLOCK_MS = 10 * 60 * 1000;
const STOCK_PATHS = /^\/(stock|m\/boxes|m\/items|export\.xlsx)(\/|$|\?)/;

function stockUnlocked(req) {
  return Date.now() - (req.session.stockUnlockedAt || 0) < STOCK_UNLOCK_MS;
}

router.post('/stock-unlock', authLimiter, async (req, res, next) => {
  try {
    const back = String(req.body.back || '/stock');
    const target = STOCK_PATHS.test(back) ? back : '/stock';
    const auth = await authRow();
    const counter = sec.verifyTotp(sec.decrypt(auth.totp_secret_enc), req.body.code);
    // The same code used to log in a moment ago is accepted; older ones are not.
    if (counter === null || counter < Number(auth.totp_last_counter)) {
      await sec.audit(req, 'stock_unlock_failed');
      return res.status(401).render('erp/stock-lock', { page: { title: 'Stock locked — ERP' }, back: target, error: 'That code did not match. Use the newest code from the app.', hasPasskeys: (await passkeys.count()) > 0 });
    }
    await db.query('UPDATE erp_auth SET totp_last_counter = GREATEST(totp_last_counter, $1) WHERE id = 1', [counter]);
    req.session.stockUnlockedAt = Date.now();
    await sec.audit(req, 'stock_unlocked');
    // Save before redirecting so the next page already sees the unlock.
    req.session.save((err) => (err ? next(err) : res.redirect(req.baseUrl + target)));
  } catch (err) {
    next(err);
  }
});

router.post('/stock-lock', (req, res) => {
  req.session.stockUnlockedAt = 0;
  res.redirect(`${req.baseUrl}/`);
});

router.use(async (req, res, next) => {
  if (!STOCK_PATHS.test(req.path) || stockUnlocked(req)) return next();
  if (req.method !== 'GET') return res.redirect(`${req.baseUrl}/stock`);
  try {
    res.render('erp/stock-lock', { page: { title: 'Stock locked — ERP' }, back: req.originalUrl.slice(req.baseUrl.length), error: null, hasPasskeys: (await passkeys.count()) > 0 });
  } catch (err) {
    next(err);
  }
});

router.use((req, res, next) => {
  res.locals.stockOpen = stockUnlocked(req);
  next();
});

async function partiesMap() {
  const rows = await db.many('SELECT id, kind, name, firm, cancelled_at FROM erp_parties ORDER BY name');
  return { rows, byId: Object.fromEntries(rows.map((p) => [String(p.id), p])) };
}

function partyLabel(p) {
  if (!p) return '';
  return p.firm && p.firm !== p.name ? `${p.name} (${p.firm})` : p.name;
}

router.get('/', async (req, res, next) => {
  try {
    const [approvalsOut, repairsOut, ordersPending, lastRent, recent, balances, tally, todayRows, parties] = await Promise.all([
      db.many(`SELECT p.id, p.name, COUNT(*)::int AS n, COALESCE(SUM(a.quantity),0)::int AS pieces, COALESCE(SUM(a.weight),0) AS weight
               FROM erp_approvals a JOIN erp_parties p ON p.id = a.salesman_id
               WHERE a.status = 'out' AND a.cancelled_at IS NULL GROUP BY p.id, p.name ORDER BY p.name`),
      db.many(`SELECT p.name, COUNT(*)::int AS n, COALESCE(SUM(r.weight),0) AS weight
               FROM erp_repairs r JOIN erp_parties p ON p.id = r.karigar_id
               WHERE r.status = 'out' AND r.cancelled_at IS NULL GROUP BY p.name ORDER BY p.name`),
      db.one(`SELECT COUNT(*)::int AS n FROM erp_orders WHERE status = 'pending' AND cancelled_at IS NULL`),
      db.one(`SELECT r.received_date, r.period_upto, r.amount, p.name FROM erp_rent r JOIN erp_parties p ON p.id = r.tenant_id
              WHERE r.cancelled_at IS NULL ORDER BY r.received_date DESC LIMIT 1`),
      db.many(`SELECT * FROM erp_audit ORDER BY at DESC LIMIT 8`),
      ledgerBalances(),
      db.one(`SELECT value FROM erp_settings WHERE key = 'tally_url'`),
      db.many(`SELECT * FROM erp_metal_moves WHERE move_date = $1 AND cancelled_at IS NULL ORDER BY id`, [todayIST()]),
      partiesMap(),
    ]);
    const daily = byKey.daily;
    const todayCols = buildColumns({ ...daily, columns: ['activity', 'party_id', 'client', 'item', 'weight', 'amount'] }, parties);
    res.render('erp/dashboard', {
      page: { title: 'Dashboard — ERP' },
      approvalsOut, repairsOut, ordersPending, lastRent, recent,
      balances: balances.filter((b) => Math.abs(b.gold) > 0.0005 || Math.abs(b.silver) > 0.0005),
      tallyUrl: tally && tally.value,
      todayRows, todayCols, today: todayIST(),
    });
  } catch (err) {
    next(err);
  }
});

// Net metal per person from Daily Activity: issued adds, received subtracts (fine weight when purity is
// known, otherwise gross weight).
async function ledgerBalances() {
  const rows = await db.many(`
    SELECT p.id, p.name, p.kind, m.metal,
      SUM(CASE WHEN m.direction = 'out' THEN 1 ELSE -1 END * COALESCE(m.weight * m.purity / 100, m.weight)) AS net
    FROM erp_metal_moves m JOIN erp_parties p ON p.id = m.party_id
    WHERE m.cancelled_at IS NULL AND m.direction IN ('out', 'in') AND m.weight IS NOT NULL
    GROUP BY p.id, p.name, p.kind, m.metal`);
  const out = {};
  rows.forEach((r) => {
    out[r.id] = out[r.id] || { id: r.id, name: r.name, kind: r.kind, gold: 0, silver: 0 };
    out[r.id][r.metal === 'silver' ? 'silver' : 'gold'] += Number(r.net) || 0;
  });
  return Object.values(out).sort((a, b) => a.name.localeCompare(b.name));
}

/* ─────────────────────── generic screens ─────────────────────── */

function fieldOptions(field, parties) {
  if (field.type === 'select') return field.options;
  if (field.type === 'party') {
    return parties.rows
      .filter((p) => !p.cancelled_at && (!field.kinds || field.kinds.includes(p.kind)))
      .map((p) => ({ value: String(p.id), label: partyLabel(p) }));
  }
  return null;
}

function displayValue(mod, field, value, parties) {
  if (value === null || value === undefined || value === '') return '';
  if (field.type === 'party') return partyLabel(parties.byId[String(value)]) || `#${value}`;
  if (field.type === 'select') {
    const opt = field.options.find((o) => o.value === value);
    return opt ? opt.label.split(' — ')[0] : value;
  }
  if (field.type === 'date') return FMT.date(value);
  if (field.type === 'number') return field.label.includes('₹') ? FMT.money(value) : field.step === '0.001' ? FMT.weight(value) : FMT.int(value) || String(value);
  return String(value);
}

function buildColumns(mod, parties) {
  return mod.columns.map((c) => {
    if (typeof c === 'string') {
      const field = mod.fields.find((f) => f.name === c);
      return { label: field.label, cell: (r) => displayValue(mod, field, r[c], parties), numeric: ['number', 'int'].includes(field.type) };
    }
    if (c.text) return { label: c.label, cell: c.text, numeric: c.numeric !== false };
    if (c.diff) return { label: c.label, cell: (r, i, rows) => FMT.signedWeight(c.value(r, i, rows)), cls: (r, i, rows) => { const v = c.value(r, i, rows); return v < -0.0005 ? 'erp-neg' : v > 0.0005 ? 'erp-pos' : ''; }, numeric: true };
    return { label: c.label, cell: (r, i, rows) => FMT[c.format || 'weight'](c.value(r, i, rows)), numeric: true };
  });
}

/* ───────────────────── approvals (per salesman) ───────────────────── */

// The approval list is grouped by salesman: names first, then one person's
// pieces, with print and delete. Add/edit still use the generic form.
router.get('/m/approvals', (req, res) => {
  const pid = /^\d+$/.test(String(req.query.salesman_id || '')) ? `/p/${req.query.salesman_id}` : '';
  res.redirect(`${req.baseUrl}/approvals${pid}${req.query.saved ? '?saved=1' : ''}`);
});

router.get('/approvals', async (req, res, next) => {
  try {
    const people = await db.many(`
      SELECT p.id, p.name, p.firm, COUNT(a.id)::int AS entries,
        COUNT(a.id) FILTER (WHERE a.status = 'out')::int AS out_entries,
        COALESCE(SUM(a.quantity) FILTER (WHERE a.status = 'out'), 0)::int AS out_pieces,
        COALESCE(SUM(a.weight) FILTER (WHERE a.status = 'out'), 0) AS out_weight
      FROM erp_parties p JOIN erp_approvals a ON a.salesman_id = p.id AND a.cancelled_at IS NULL
      GROUP BY p.id ORDER BY p.name`);
    const salesmen = await db.many(`SELECT id, name, firm FROM erp_parties WHERE kind = 'salesman' AND cancelled_at IS NULL ORDER BY name`);
    res.render('erp/approvals', { page: { title: 'Approval — ERP' }, people, salesmen, partyLabel, notice: noticeFrom(req) });
  } catch (err) {
    next(err);
  }
});

async function approvalsFor(partyId) {
  const person = await db.one('SELECT * FROM erp_parties WHERE id = $1', [partyId]);
  if (!person) return null;
  const rows = await db.many(`SELECT * FROM erp_approvals WHERE salesman_id = $1 AND cancelled_at IS NULL
    ORDER BY CASE WHEN status = 'out' THEN 0 ELSE 1 END, issue_date DESC, id DESC`, [partyId]);
  const out = rows.filter((r) => r.status === 'out');
  const totals = {
    outPieces: out.reduce((a, r) => a + (r.quantity || 0), 0),
    outWeight: out.reduce((a, r) => a + (num(r.weight) || 0), 0),
    pieces: rows.reduce((a, r) => a + (r.quantity || 0), 0),
    weight: rows.reduce((a, r) => a + (num(r.weight) || 0), 0),
  };
  return { person, rows, totals };
}

router.get('/approvals/p/:id(\\d+)', async (req, res, next) => {
  try {
    const data = await approvalsFor(req.params.id);
    if (!data) return res.status(404).send('Not found');
    res.render('erp/approvals-person', { page: { title: `Approval — ${data.person.name} — ERP` }, ...data, partyLabel, notice: noticeFrom(req), printedAt: FMT.time(new Date()) });
  } catch (err) {
    next(err);
  }
});

// Deleting approvals is permanent (on the owner's request); the change log
// keeps a copy of what was deleted.
router.post('/approvals/:id(\\d+)/delete', async (req, res, next) => {
  try {
    const row = await db.one('DELETE FROM erp_approvals WHERE id = $1 RETURNING *', [req.params.id]);
    if (!row) return res.redirect(`${req.baseUrl}/approvals`);
    await sec.audit(req, 'delete', 'approvals', Number(row.id), row);
    res.redirect(`${req.baseUrl}/approvals/p/${row.salesman_id}?deleted=1`);
  } catch (err) {
    next(err);
  }
});

router.post('/approvals/p/:id(\\d+)/delete-all', async (req, res, next) => {
  try {
    const { rows } = await db.query('DELETE FROM erp_approvals WHERE salesman_id = $1 RETURNING *', [req.params.id]);
    await sec.audit(req, 'delete_all', 'approvals', Number(req.params.id), { count: rows.length, rows });
    res.redirect(`${req.baseUrl}/approvals?deleted=${rows.length}`);
  } catch (err) {
    next(err);
  }
});

router.post('/approvals/delete-all', async (req, res, next) => {
  try {
    const { rows } = await db.query('DELETE FROM erp_approvals RETURNING *');
    await sec.audit(req, 'delete_all', 'approvals', null, { count: rows.length, rows });
    res.redirect(`${req.baseUrl}/approvals?deleted=${rows.length}`);
  } catch (err) {
    next(err);
  }
});

function noticeFrom(req) {
  if (req.query.saved) return /^\d+$/.test(req.query.saved) && req.query.saved !== '1' ? `Saved ${req.query.saved} entries.` : 'Saved.';
  if (req.query.deleted) return /^\d+$/.test(req.query.deleted) && req.query.deleted !== '1' ? `Deleted ${req.query.deleted} entries.` : 'Deleted.';
  return null;
}

// Orders were split into client and factory orders.
router.get(/^\/m\/orders(\/.*)?$/, (req, res) => res.redirect(`${req.baseUrl}/m/${req.query.order_kind === 'customer' ? 'client_orders' : 'factory_orders'}`));

// The Metal Ledger was renamed Daily Activity; keep old bookmarks working.
router.get(/^\/m\/ledger(\/.*)?$/, (req, res) => res.redirect(`${req.baseUrl}/m/daily${req.params[0] || ''}`));

router.get('/m/:key', async (req, res, next) => {
  try {
    const mod = byKey[req.params.key];
    if (!mod) return res.status(404).send('Not found');
    const parties = await partiesMap();
    const where = [];
    const params = [];
    if (req.query.cancelled !== '1') where.push('cancelled_at IS NULL');
    for (const [k, v] of Object.entries(mod.fixed || {})) { params.push(v); where.push(`${k} = $${params.length}`); }
    for (const f of mod.filters || []) {
      const v = req.query[f.name];
      if (v) { params.push(v); where.push(`${f.name}::text = $${params.length}`); }
    }
    const range = { from: '', to: '' };
    if (mod.dateField) {
      for (const [k, op] of [['from', '>='], ['to', '<=']]) {
        const v = String(req.query[k] || '');
        if (/^\d{4}-\d{2}-\d{2}$/.test(v)) { range[k] = v; params.push(v); where.push(`${mod.dateField} ${op} $${params.length}`); }
      }
    }
    const q = String(req.query.q || '').trim();
    if (q) {
      const cols = mod.searchable || mod.fields.filter((f) => ['text', 'textarea'].includes(f.type)).map((f) => f.name);
      params.push(`%${q}%`);
      where.push(`(${cols.map((c) => `${c} ILIKE $${params.length}`).join(' OR ')})`);
    }
    const rows = await db.many(`SELECT * FROM ${mod.table} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${mod.orderBy} LIMIT 1000`, params);
    const filters = await Promise.all((mod.filters || []).map(async (f) => {
      const field = mod.fields.find((x) => x.name === f.name);
      // distinct: offer every value already used in that column (e.g. item names).
      // numeric: sort like numbers (2 before 10); ranges such as 1.5-2 sort by their first number.
      const sc = scope(mod, 1);
      let options = f.distinct
        ? (await db.many(`SELECT DISTINCT ${f.name} AS v FROM ${mod.table} WHERE cancelled_at IS NULL AND ${f.name} IS NOT NULL AND ${f.name}::text <> ''${sc.sql} ORDER BY 1`, sc.params)).map((r) => ({ value: r.v, label: f.numeric ? `${r.v} g` : r.v }))
        : fieldOptions(field, parties);
      // usedOnly: list only the options that have entries (e.g. item types with orders).
      if (f.usedOnly) {
        const used = new Set((await db.many(`SELECT DISTINCT ${f.name}::text AS v FROM ${mod.table} WHERE cancelled_at IS NULL AND ${f.name} IS NOT NULL${sc.sql}`, sc.params)).map((r) => r.v));
        options = options.filter((o) => used.has(String(o.value)) || String(req.query[f.name] || '') === String(o.value));
      }
      if (f.distinct && f.numeric) options.sort((a, b) => (parseFloat(a.value) || 0) - (parseFloat(b.value) || 0) || String(a.value).localeCompare(String(b.value)));
      return { name: f.name, label: field.label, options, value: req.query[f.name] || '' };
    }));
    res.render('erp/list', {
      page: { title: `${mod.title} — ERP` },
      mod, rows, filters, q, range, today: todayIST(), showCancelled: req.query.cancelled === '1',
      columns: buildColumns(mod, parties),
      groups: mod.groupBy ? groupRows(mod, rows) : null,
      totals: mod.totals ? mod.totals(rows.filter((r) => !r.cancelled_at)) : [],
      balances: mod.key === 'daily' ? (await ledgerBalances()).filter((b) => Math.abs(b.gold) > 0.0005 || Math.abs(b.silver) > 0.0005) : null,
      notice: noticeFrom(req),
      backQs: new URLSearchParams(Object.entries(req.query).filter(([k, v]) => typeof v === 'string' && !['saved', 'deleted'].includes(k))).toString(),
    });
  } catch (err) {
    next(err);
  }
});

// Rows split into sections (e.g. factory orders by item type), in the
// order the field's options are listed.
function groupRows(mod, rows) {
  const field = mod.fields.find((f) => f.name === mod.groupBy);
  const order = field.options.map((o) => o.value);
  const map = new Map();
  rows.forEach((r) => {
    const k = r[mod.groupBy] || 'Other';
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  });
  return [...map.entries()]
    .sort((a, b) => (order.indexOf(a[0]) + 1 || 99) - (order.indexOf(b[0]) + 1 || 99))
    .map(([name, list]) => ({ name, rows: list, totals: mod.groupTotals ? mod.groupTotals(list.filter((r) => !r.cancelled_at)) : null }));
}

function parseInput(mod, body) {
  const data = {};
  const errors = [];
  for (const f of mod.fields) {
    let v = body[f.name];
    v = v === undefined ? '' : String(v).trim();
    if (v === '') {
      if (f.required) errors.push(`${f.label} is required.`);
      data[f.name] = null;
      continue;
    }
    if (f.type === 'number' || f.type === 'int') {
      const n = Number(v.replace(/,/g, ''));
      if (!Number.isFinite(n)) { errors.push(`${f.label} must be a number.`); continue; }
      data[f.name] = f.type === 'int' ? Math.round(n) : n;
    } else if (f.type === 'date') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) { errors.push(`${f.label} is not a valid date.`); continue; }
      data[f.name] = v;
    } else if (f.type === 'select') {
      if (!f.options.some((o) => o.value === v)) { errors.push(`${f.label}: choose an option.`); continue; }
      data[f.name] = v;
    } else if (f.type === 'party') {
      if (!/^\d+$/.test(v)) { errors.push(`${f.label}: choose a contact.`); continue; }
      data[f.name] = Number(v);
    } else {
      data[f.name] = v.slice(0, 2000);
    }
  }
  if (mod.prepare && !errors.length) errors.push(...mod.prepare(data).errors);
  return { data, errors };
}

// Screens that share a table (client / factory orders) only see their own rows.
function scope(mod, firstParam = 1) {
  const keys = Object.keys(mod.fixed || {});
  return { sql: keys.map((k, i) => ` AND ${k} = $${firstParam + i}`).join(''), params: keys.map((k) => mod.fixed[k]) };
}

async function scopedRow(mod, id) {
  const sc = scope(mod, 2);
  return db.one(`SELECT * FROM ${mod.table} WHERE id = $1${sc.sql}`, [id, ...sc.params]);
}

function todayIST() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

async function renderForm(req, res, mod, { row, values, errors }) {
  const parties = await partiesMap();
  res.status(errors && errors.length ? 400 : 200).render('erp/form', {
    page: { title: `${row ? 'Edit' : 'Add'} ${mod.singular} — ERP` },
    mod, row, values: values || {}, errors: errors || [],
    fields: mod.fields.map((f) => ({ ...f, options: fieldOptions(f, parties) })),
    partyKinds: PARTY_KINDS,
  });
}

/* ─────────────── staff sales: many items in one go ─────────────── */

// Pick the date and staff member once, then type as many item + weight
// lines as needed. Each line is saved as its own sale (edit one by one later).
const arr = (v) => (Array.isArray(v) ? v : v === undefined ? [] : [v]).map((x) => String(x).trim());

async function renderStaffBulk(req, res, { values, lines, errors }) {
  const parties = await partiesMap();
  const mod = byKey.staff_sales;
  const blank = Array.from({ length: Math.max(0, 8 - lines.length) }, () => ({ item: '', weight: '' }));
  res.status(errors.length ? 400 : 200).render('erp/staff-bulk', {
    page: { title: 'Add staff sales — ERP' },
    mod, values, errors, lines: [...lines, ...blank],
    staff: fieldOptions(mod.fields.find((f) => f.name === 'staff_id'), parties),
  });
}

router.get('/m/staff_sales/new', async (req, res, next) => {
  try {
    const sid = /^\d+$/.test(String(req.query.staff_id || '')) ? req.query.staff_id : '';
    await renderStaffBulk(req, res, { values: { sale_date: todayIST(), staff_id: sid }, lines: [], errors: [] });
  } catch (err) {
    next(err);
  }
});

router.post('/m/staff_sales/new', async (req, res, next) => {
  try {
    const mod = byKey.staff_sales;
    const values = { sale_date: String(req.body.sale_date || '').trim(), staff_id: String(req.body.staff_id || '').trim() };
    const items = arr(req.body.item);
    const weights = arr(req.body.weight);
    const lines = [];
    const errors = [];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(values.sale_date)) errors.push('Date is required.');
    const staffOk = /^\d+$/.test(values.staff_id) && (await db.one(`SELECT id FROM erp_parties WHERE id = $1 AND kind = 'staff'`, [values.staff_id]));
    if (!staffOk) errors.push('Choose the staff member.');
    for (let i = 0; i < Math.max(items.length, weights.length); i++) {
      const item = (items[i] || '').slice(0, 2000);
      const w = weights[i] || '';
      if (!item && !w) continue;
      lines.push({ item, weight: weights[i] || '' });
      if (!item) errors.push(`Line ${lines.length}: item name is missing.`);
      if (!w) errors.push(`Line ${lines.length}: weight is missing.`);
      else if (!/^\d*\.?\d+$/.test(w)) errors.push(`Line ${lines.length}: weight must be a number like 3.25 (use a dot, not a comma).`);
    }
    if (!lines.length) errors.push('Enter at least one item with its weight.');
    if (errors.length) return renderStaffBulk(req, res, { values, lines, errors });

    const client = await db.pool.connect();
    const ids = [];
    try {
      await client.query('BEGIN');
      for (const l of lines) {
        const r = await client.query(
          'INSERT INTO erp_staff_sales (sale_date, staff_id, item, weight) VALUES ($1, $2, $3, $4) RETURNING id',
          [values.sale_date, Number(values.staff_id), l.item, Number(l.weight)]
        );
        ids.push(Number(r.rows[0].id));
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    await sec.audit(req, 'create', mod.key, ids[0], { sale_date: values.sale_date, staff_id: Number(values.staff_id), count: ids.length, ids, lines });
    res.redirect(`${req.baseUrl}/m/staff_sales?saved=${ids.length}&staff_id=${values.staff_id}&from=${values.sale_date}&to=${values.sale_date}`);
  } catch (err) {
    next(err);
  }
});

router.get('/m/:key/new', async (req, res, next) => {
  try {
    const mod = byKey[req.params.key];
    if (!mod) return res.status(404).send('Not found');
    const today = todayIST();
    const defaults = {};
    mod.fields.forEach((f) => {
      if (f.type === 'date' && f.required) defaults[f.name] = today;
      if (f.type === 'select' && f.required) defaults[f.name] = f.options[0].value;
      if (f.default !== undefined) defaults[f.name] = f.default;
    });
    await renderForm(req, res, mod, { values: { ...defaults, ...req.query } });
  } catch (err) {
    next(err);
  }
});

router.post('/m/:key/new', async (req, res, next) => {
  try {
    const mod = byKey[req.params.key];
    if (!mod) return res.status(404).send('Not found');
    const { data, errors } = parseInput(mod, req.body);
    if (errors.length) return renderForm(req, res, mod, { values: req.body, errors });
    Object.assign(data, mod.fixed || {});
    const cols = Object.keys(data);
    const row = await db.one(
      `INSERT INTO ${mod.table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      cols.map((c) => data[c])
    );
    await sec.audit(req, 'create', mod.key, row.id, data);
    res.redirect(`${req.baseUrl}/m/${mod.key}?saved=1${data.salesman_id ? `&salesman_id=${data.salesman_id}` : ''}`);
  } catch (err) {
    next(err);
  }
});

router.get('/m/:key/:id(\\d+)', async (req, res, next) => {
  try {
    const mod = byKey[req.params.key];
    if (!mod) return res.status(404).send('Not found');
    const row = await scopedRow(mod, req.params.id);
    if (!row) return res.status(404).send('Not found');
    await renderForm(req, res, mod, { row, values: row });
  } catch (err) {
    next(err);
  }
});

router.post('/m/:key/:id(\\d+)', async (req, res, next) => {
  try {
    const mod = byKey[req.params.key];
    if (!mod) return res.status(404).send('Not found');
    const before = await scopedRow(mod, req.params.id);
    if (!before) return res.status(404).send('Not found');
    const { data, errors } = parseInput(mod, req.body);
    if (errors.length) return renderForm(req, res, mod, { row: before, values: req.body, errors });
    const cols = Object.keys(data);
    await db.query(
      `UPDATE ${mod.table} SET ${cols.map((c, i) => `${c} = $${i + 1}`).join(', ')}, updated_at = now() WHERE id = $${cols.length + 1}`,
      [...cols.map((c) => data[c]), req.params.id]
    );
    const changed = {};
    cols.forEach((c) => {
      if (String(before[c] ?? '') !== String(data[c] ?? '')) changed[c] = { from: before[c], to: data[c] };
    });
    await sec.audit(req, 'update', mod.key, Number(req.params.id), changed);
    res.redirect(`${req.baseUrl}/m/${mod.key}?saved=1${data.salesman_id ? `&salesman_id=${data.salesman_id}` : ''}`);
  } catch (err) {
    next(err);
  }
});

// Nothing is ever hard-deleted: cancel keeps the row (with a reason) so the
// record stays complete and explainable.
router.post('/m/:key/:id(\\d+)/cancel', async (req, res, next) => {
  try {
    const mod = byKey[req.params.key];
    if (!mod) return res.status(404).send('Not found');
    const reason = String(req.body.reason || '').trim().slice(0, 500);
    if (!reason) return res.status(400).send('Please give a reason for cancelling. <a href="javascript:history.back()">Go back</a>');
    if (!(await scopedRow(mod, req.params.id))) return res.status(404).send('Not found');
    await db.query(`UPDATE ${mod.table} SET cancelled_at = now(), cancel_reason = $1, updated_at = now() WHERE id = $2 AND cancelled_at IS NULL`, [reason, req.params.id]);
    await sec.audit(req, 'cancel', mod.key, Number(req.params.id), { reason });
    res.redirect(`${req.baseUrl}/m/${mod.key}?saved=1`);
  } catch (err) {
    next(err);
  }
});

// Permanent delete from any list, on the owner's request. The change log
// keeps a copy of the row.
router.post('/m/:key/:id(\\d+)/delete', async (req, res, next) => {
  try {
    const mod = byKey[req.params.key];
    if (!mod) return res.status(404).send('Not found');
    const row = await scopedRow(mod, req.params.id);
    if (!row) return res.redirect(`${req.baseUrl}/m/${mod.key}`);
    try {
      await db.query(`DELETE FROM ${mod.table} WHERE id = $1`, [row.id]);
    } catch (err) {
      // A contact still used by other entries can't be removed.
      if (err.code === '23503') return res.status(400).send(`This ${mod.singular} is still used in other entries (orders, daily activity, approvals …), so it can't be deleted. Delete or change those entries first, or cancel it instead. <a href="javascript:history.back()">Go back</a>`);
      throw err;
    }
    await sec.audit(req, 'delete', mod.key, Number(row.id), row);
    // Back to the same filtered list (only ever this screen's own list).
    const qs = new URLSearchParams(String(req.body.back_qs || ''));
    qs.delete('saved');
    qs.set('deleted', '1');
    res.redirect(`${req.baseUrl}/m/${mod.key}?${qs}`);
  } catch (err) {
    next(err);
  }
});

router.post('/m/:key/:id(\\d+)/restore', async (req, res, next) => {
  try {
    const mod = byKey[req.params.key];
    if (!mod) return res.status(404).send('Not found');
    if (!(await scopedRow(mod, req.params.id))) return res.status(404).send('Not found');
    await db.query(`UPDATE ${mod.table} SET cancelled_at = NULL, cancel_reason = NULL, updated_at = now() WHERE id = $1`, [req.params.id]);
    await sec.audit(req, 'restore', mod.key, Number(req.params.id));
    res.redirect(`${req.baseUrl}/m/${mod.key}?cancelled=1&saved=1`);
  } catch (err) {
    next(err);
  }
});

/* ───────────────────────── stock checks ───────────────────────── */

async function checkWithLines(id) {
  const check = await db.one('SELECT * FROM erp_stock_checks WHERE id = $1', [id]);
  if (!check) return null;
  const lines = await db.many(
    `SELECT l.*, i.name FROM erp_stock_check_lines l JOIN erp_stock_items i ON i.id = l.item_id WHERE l.check_id = $1 ORDER BY i.name`,
    [id]
  );
  return { check, lines };
}

router.get('/stock', async (req, res, next) => {
  try {
    const checks = await db.many(`
      SELECT c.*, COUNT(l.id)::int AS lines,
        COALESCE(SUM(l.quantity),0)::int AS pieces, COALESCE(SUM(l.weight),0) AS weight,
        COUNT(*) FILTER (WHERE l.matched = false)::int AS mismatches
      FROM erp_stock_checks c LEFT JOIN erp_stock_check_lines l ON l.check_id = c.id
      WHERE c.cancelled_at IS NULL GROUP BY c.id ORDER BY c.check_date DESC, c.id DESC`);
    // One table: items down the side, the latest checks across (newest first).
    const shown = checks.slice(0, Math.min(Math.max(Number(req.query.n) || 6, 1), 24));
    const lines = shown.length ? await db.many('SELECT * FROM erp_stock_check_lines WHERE check_id = ANY($1)', [shown.map((c) => c.id)]) : [];
    const cell = {};
    lines.forEach((l) => { cell[`${l.item_id}:${l.check_id}`] = l; });
    const items = (await db.many('SELECT id, name, purity, cancelled_at FROM erp_stock_items ORDER BY name'))
      .filter((it) => shown.some((c) => cell[`${it.id}:${c.id}`]));
    res.render('erp/stock-list', { page: { title: 'Stock Checks — ERP' }, checks, shown, items, cell, notice: req.query.saved ? 'Saved.' : null });
  } catch (err) {
    next(err);
  }
});

async function stockFormData(checkId) {
  const items = await db.many('SELECT * FROM erp_stock_items WHERE cancelled_at IS NULL ORDER BY name');
  const prev = await db.one(
    `SELECT id FROM erp_stock_checks WHERE cancelled_at IS NULL ${checkId ? 'AND id <> $1' : ''} ORDER BY check_date DESC, id DESC LIMIT 1`,
    checkId ? [checkId] : []
  );
  const prevLines = prev ? Object.fromEntries((await db.many('SELECT * FROM erp_stock_check_lines WHERE check_id = $1', [prev.id])).map((l) => [String(l.item_id), l])) : {};
  return { items, prevLines };
}

router.get('/stock/new', async (req, res, next) => {
  try {
    const { items, prevLines } = await stockFormData(null);
    res.render('erp/stock-form', {
      page: { title: 'New stock check — ERP' }, check: null, lines: {}, items, prevLines, errors: [],
      checkDate: new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
    });
  } catch (err) {
    next(err);
  }
});

async function saveStockLines(client, checkId, items, body) {
  await client.query('DELETE FROM erp_stock_check_lines WHERE check_id = $1', [checkId]);
  let saved = 0;
  for (const item of items) {
    const q = String(body[`q_${item.id}`] || '').trim();
    const w = String(body[`w_${item.id}`] || '').trim();
    const m = String(body[`m_${item.id}`] || '');
    if (q === '' && w === '' && m === '') continue;
    await client.query(
      'INSERT INTO erp_stock_check_lines (check_id, item_id, quantity, weight, matched) VALUES ($1, $2, $3, $4, $5)',
      [checkId, item.id, q === '' ? null : Math.round(Number(q)), w === '' ? null : Number(w), m === 'Y' ? true : m === 'N' ? false : null]
    );
    saved++;
  }
  // New items typed into the blank rows at the bottom of the form.
  for (let n = 1; n <= 5; n++) {
    const name = String(body[`new_name_${n}`] || '').trim().slice(0, 200);
    if (!name) continue;
    let item = (await client.query('SELECT id FROM erp_stock_items WHERE lower(name) = lower($1) AND cancelled_at IS NULL LIMIT 1', [name])).rows[0];
    if (!item) item = (await client.query('INSERT INTO erp_stock_items (name) VALUES ($1) RETURNING id', [name])).rows[0];
    const q = String(body[`new_q_${n}`] || '').trim();
    const w = String(body[`new_w_${n}`] || '').trim();
    const m = String(body[`new_m_${n}`] || '');
    await client.query(
      `INSERT INTO erp_stock_check_lines (check_id, item_id, quantity, weight, matched) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (check_id, item_id) DO UPDATE SET quantity = EXCLUDED.quantity, weight = EXCLUDED.weight, matched = EXCLUDED.matched`,
      [checkId, item.id, q === '' ? null : Math.round(Number(q)), w === '' ? null : Number(w), m === 'Y' ? true : m === 'N' ? false : null]
    );
    saved++;
  }
  return saved;
}

async function handleStockSave(req, res, next, existing) {
  const client = await db.pool.connect();
  try {
    const checkDate = String(req.body.check_date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(checkDate)) {
      const { items, prevLines } = await stockFormData(existing && existing.id);
      return res.status(400).render('erp/stock-form', { page: { title: 'Stock check — ERP' }, check: existing, lines: {}, items, prevLines, errors: ['Choose a valid date.'], checkDate });
    }
    const items = await db.many('SELECT * FROM erp_stock_items WHERE cancelled_at IS NULL');
    await client.query('BEGIN');
    let id = existing && existing.id;
    if (id) {
      await client.query('UPDATE erp_stock_checks SET check_date = $1, note = $2, updated_at = now() WHERE id = $3', [checkDate, req.body.note || null, id]);
    } else {
      id = (await client.query('INSERT INTO erp_stock_checks (check_date, note) VALUES ($1, $2) RETURNING id', [checkDate, req.body.note || null])).rows[0].id;
    }
    const n = await saveStockLines(client, id, items, req.body);
    await client.query('COMMIT');
    await sec.audit(req, existing ? 'update' : 'create', 'stock_check', Number(id), { date: checkDate, lines: n });
    res.redirect(`${req.baseUrl}/stock/${id}?saved=1`);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client.release();
  }
}

router.post('/stock/new', (req, res, next) => handleStockSave(req, res, next, null));

router.get('/stock/:id(\\d+)', async (req, res, next) => {
  try {
    const data = await checkWithLines(req.params.id);
    if (!data) return res.status(404).send('Not found');
    const prev = await db.one(
      `SELECT id, check_date FROM erp_stock_checks WHERE cancelled_at IS NULL AND (check_date, id) < ($1::date, $2::bigint) ORDER BY check_date DESC, id DESC LIMIT 1`,
      [data.check.check_date, data.check.id]
    );
    const prevLines = prev ? Object.fromEntries((await db.many('SELECT * FROM erp_stock_check_lines WHERE check_id = $1', [prev.id])).map((l) => [String(l.item_id), l])) : {};
    res.render('erp/stock-view', { page: { title: `Stock check ${FMT.date(data.check.check_date)} — ERP` }, ...data, prev, prevLines, notice: req.query.saved ? 'Saved.' : null });
  } catch (err) {
    next(err);
  }
});

router.get('/stock/:id(\\d+)/edit', async (req, res, next) => {
  try {
    const data = await checkWithLines(req.params.id);
    if (!data) return res.status(404).send('Not found');
    const { items, prevLines } = await stockFormData(data.check.id);
    res.render('erp/stock-form', {
      page: { title: 'Edit stock check — ERP' }, check: data.check, items, prevLines, errors: [],
      lines: Object.fromEntries(data.lines.map((l) => [String(l.item_id), l])), checkDate: data.check.check_date,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/stock/:id(\\d+)/edit', async (req, res, next) => {
  try {
    const existing = await db.one('SELECT * FROM erp_stock_checks WHERE id = $1', [req.params.id]);
    if (!existing) return res.status(404).send('Not found');
    return handleStockSave(req, res, next, existing);
  } catch (err) {
    return next(err);
  }
});

/* ─────────────────── settings, activity, export ─────────────────── */

router.get('/settings', async (req, res, next) => {
  try {
    const [tally, auth, keys] = await Promise.all([db.one(`SELECT value FROM erp_settings WHERE key = 'tally_url'`), authRow(), passkeys.list()]);
    res.render('erp/settings', {
      page: { title: 'Settings — ERP' }, tallyUrl: tally ? tally.value : '', recoveryLeft: (auth.recovery_hashes || []).length, passkeys: keys,
      notice: req.query.saved ? 'Saved.' : null, error: req.query.error || null, codes: null,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/settings/links', async (req, res, next) => {
  try {
    const url = String(req.body.tally_url || '').trim();
    if (url && !/^https?:\/\/\S+$/i.test(url)) return res.redirect(`${req.baseUrl}/settings?error=${encodeURIComponent('The Tally link must start with http:// or https://')}`);
    await db.query(`INSERT INTO erp_settings (key, value) VALUES ('tally_url', $1) ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`, [url || null]);
    await sec.audit(req, 'settings', 'tally_url');
    res.redirect(`${req.baseUrl}/settings?saved=1`);
  } catch (err) {
    next(err);
  }
});

// Sensitive changes need the current password AND a fresh authenticator code.
async function confirmIdentity(req) {
  const auth = await authRow();
  if (!(await bcrypt.compare(String(req.body.current || ''), auth.password_hash))) return 'Current password is wrong.';
  const counter = sec.verifyTotp(sec.decrypt(auth.totp_secret_enc), req.body.code);
  if (counter === null || counter <= Number(auth.totp_last_counter)) return 'Authenticator code is wrong or already used.';
  await db.query('UPDATE erp_auth SET totp_last_counter = $1 WHERE id = 1', [counter]);
  return null;
}

router.post('/settings/password', async (req, res, next) => {
  try {
    const problem = await confirmIdentity(req);
    const back = (q) => res.redirect(`${req.baseUrl}/settings?${q}`);
    if (problem) return back(`error=${encodeURIComponent(problem)}`);
    const pw = String(req.body.password || '');
    if (pw.length < 10) return back(`error=${encodeURIComponent('Use a password of at least 10 characters.')}`);
    if (pw !== String(req.body.confirm || '')) return back(`error=${encodeURIComponent('The new passwords do not match.')}`);
    await db.query('UPDATE erp_auth SET password_hash = $1 WHERE id = 1', [await bcrypt.hash(pw, 12)]);
    await sec.audit(req, 'password_changed');
    back('saved=1');
  } catch (err) {
    next(err);
  }
});

router.post('/settings/recovery', async (req, res, next) => {
  try {
    const problem = await confirmIdentity(req);
    if (problem) return res.redirect(`${req.baseUrl}/settings?error=${encodeURIComponent(problem)}`);
    const codes = sec.newRecoveryCodes();
    await db.query('UPDATE erp_auth SET recovery_hashes = $1 WHERE id = 1', [JSON.stringify(await sec.hashRecoveryCodes(codes))]);
    await sec.audit(req, 'recovery_codes_regenerated');
    const tally = await db.one(`SELECT value FROM erp_settings WHERE key = 'tally_url'`);
    res.render('erp/settings', { page: { title: 'Settings — ERP' }, tallyUrl: tally ? tally.value : '', recoveryLeft: codes.length, passkeys: await passkeys.list(), notice: null, error: null, codes });
  } catch (err) {
    next(err);
  }
});

router.get('/activity', async (req, res, next) => {
  try {
    const rows = await db.many('SELECT * FROM erp_audit ORDER BY at DESC LIMIT 300');
    res.render('erp/activity', { page: { title: 'Activity Log — ERP' }, rows });
  } catch (err) {
    next(err);
  }
});

router.get('/export.xlsx', async (req, res, next) => {
  try {
    const parties = await partiesMap();
    const sheets = [];
    for (const mod of MODULES) {
      const sc = scope(mod);
      const rows = await db.many(`SELECT * FROM ${mod.table} WHERE TRUE${sc.sql} ORDER BY id`, sc.params);
      const header = ['ID', ...mod.fields.map((f) => f.label), 'Cancelled at', 'Cancel reason'];
      const body = rows.map((r) => [
        Number(r.id),
        ...mod.fields.map((f) => {
          const v = r[f.name];
          if (v === null || v === undefined) return '';
          if (f.type === 'party') return partyLabel(parties.byId[String(v)]);
          if (f.type === 'number' || f.type === 'int') return Number(v);
          if (f.type === 'date') return FMT.date(v);
          return String(v);
        }),
        r.cancelled_at ? FMT.time(r.cancelled_at) : '',
        r.cancel_reason || '',
      ]);
      sheets.push({ name: mod.title, rows: [header, ...body] });
    }
    const lines = await db.many(`
      SELECT c.check_date, i.name, l.quantity, l.weight, l.matched, c.cancelled_at
      FROM erp_stock_check_lines l JOIN erp_stock_checks c ON c.id = l.check_id JOIN erp_stock_items i ON i.id = l.item_id
      ORDER BY c.check_date, i.name`);
    sheets.push({
      name: 'Stock Checks',
      rows: [['Check date', 'Item', 'Quantity', 'Weight (g)', 'Matched', 'Cancelled'],
        ...lines.map((l) => [FMT.date(l.check_date), l.name, l.quantity ?? '', l.weight ?? '', l.matched === null ? '' : l.matched ? 'Y' : 'N', l.cancelled_at ? 'yes' : ''])],
    });
    await sec.audit(req, 'export');
    const stamp = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', `attachment; filename="bansal-erp-${stamp}.xlsx"`);
    res.send(buildWorkbook(sheets));
  } catch (err) {
    next(err);
  }
});

router.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  logger.error('erp: request failed', err.stack || err.message);
  res.status(500).send('Something went wrong. Go back and try again.');
});

module.exports = router;
