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
  { href: '/m/ledger', label: 'Metal Ledger' },
  { href: '/m/approvals', label: 'Approval (Salesmen)' },
  { href: '/m/orders', label: 'Orders' },
  { href: '/m/repairs', label: 'Repairs' },
  { href: '/stock', label: 'Stock Checks' },
  { href: '/m/boxes', label: 'Box Weights' },
  { href: '/m/payal', label: 'Payal Sales' },
  { href: '/m/rent', label: 'Rent Received' },
  { href: '/m/rates', label: 'Vendor Rates' },
  { href: '/m/parties', label: 'Contacts' },
  { href: '/m/items', label: 'Stock Items' },
  { href: '/activity', label: 'Activity Log' },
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
    res.render('erp/login', { page: { title: 'ERP' }, error: null, needsSetup: false });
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

/* ───────────────── everything below needs a login ───────────────── */

router.use(requireAuth);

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
    const [approvalsOut, repairsOut, ordersPending, lastCheck, boxes, lastRent, recent, balances, tally] = await Promise.all([
      db.many(`SELECT p.name, COUNT(*)::int AS n, COALESCE(SUM(a.quantity),0)::int AS pieces, COALESCE(SUM(a.weight),0) AS weight
               FROM erp_approvals a JOIN erp_parties p ON p.id = a.salesman_id
               WHERE a.status = 'out' AND a.cancelled_at IS NULL GROUP BY p.name ORDER BY p.name`),
      db.many(`SELECT p.name, COUNT(*)::int AS n, COALESCE(SUM(r.weight),0) AS weight
               FROM erp_repairs r JOIN erp_parties p ON p.id = r.karigar_id
               WHERE r.status = 'out' AND r.cancelled_at IS NULL GROUP BY p.name ORDER BY p.name`),
      db.one(`SELECT COUNT(*)::int AS n FROM erp_orders WHERE status = 'pending' AND cancelled_at IS NULL`),
      db.one(`SELECT c.id, c.check_date,
                COUNT(l.id)::int AS lines,
                COUNT(*) FILTER (WHERE l.matched = false)::int AS mismatches,
                COALESCE(SUM(l.weight),0) AS weight
              FROM erp_stock_checks c LEFT JOIN erp_stock_check_lines l ON l.check_id = c.id
              WHERE c.cancelled_at IS NULL GROUP BY c.id ORDER BY c.check_date DESC, c.id DESC LIMIT 1`),
      db.many(`SELECT * FROM erp_box_checks WHERE cancelled_at IS NULL ORDER BY check_date DESC, id DESC LIMIT 2`),
      db.one(`SELECT r.received_date, r.period_upto, r.amount, p.name FROM erp_rent r JOIN erp_parties p ON p.id = r.tenant_id
              WHERE r.cancelled_at IS NULL ORDER BY r.received_date DESC LIMIT 1`),
      db.many(`SELECT * FROM erp_audit ORDER BY at DESC LIMIT 8`),
      ledgerBalances(),
      db.one(`SELECT value FROM erp_settings WHERE key = 'tally_url'`),
    ]);
    const boxTotal = (b) => (b ? ['box1', 'box2', 'box3', 'box4'].reduce((a, k) => a + (num(b[k]) || 0), 0) : null);
    res.render('erp/dashboard', {
      page: { title: 'Dashboard — ERP' },
      approvalsOut, repairsOut, ordersPending, lastCheck, lastRent, recent,
      balances: balances.filter((b) => Math.abs(b.gold) > 0.0005 || Math.abs(b.silver) > 0.0005),
      box: boxes[0] ? { date: boxes[0].check_date, total: boxTotal(boxes[0]), diff: boxes[1] ? boxTotal(boxes[0]) - boxTotal(boxes[1]) : null, box5: boxes[0].box5 } : null,
      tallyUrl: tally && tally.value,
    });
  } catch (err) {
    next(err);
  }
});

// Net metal per person: OUT adds, IN subtracts (fine weight when purity is
// known, otherwise gross weight).
async function ledgerBalances() {
  const rows = await db.many(`
    SELECT p.id, p.name, p.kind, m.metal,
      SUM(CASE WHEN m.direction = 'out' THEN 1 ELSE -1 END * COALESCE(m.weight * m.purity / 100, m.weight)) AS net
    FROM erp_metal_moves m JOIN erp_parties p ON p.id = m.party_id
    WHERE m.cancelled_at IS NULL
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
    return { label: c.label, cell: (r, i, rows) => FMT[c.format || 'weight'](c.value(r, i, rows)), numeric: true };
  });
}

router.get('/m/:key', async (req, res, next) => {
  try {
    const mod = byKey[req.params.key];
    if (!mod) return res.status(404).send('Not found');
    const parties = await partiesMap();
    const where = [];
    const params = [];
    if (req.query.cancelled !== '1') where.push('cancelled_at IS NULL');
    for (const f of mod.filters || []) {
      const v = req.query[f.name];
      if (v) { params.push(v); where.push(`${f.name}::text = $${params.length}`); }
    }
    const q = String(req.query.q || '').trim();
    if (q) {
      const cols = mod.searchable || mod.fields.filter((f) => ['text', 'textarea'].includes(f.type)).map((f) => f.name);
      params.push(`%${q}%`);
      where.push(`(${cols.map((c) => `${c} ILIKE $${params.length}`).join(' OR ')})`);
    }
    const rows = await db.many(`SELECT * FROM ${mod.table} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${mod.orderBy} LIMIT 1000`, params);
    const filters = (mod.filters || []).map((f) => {
      const field = mod.fields.find((x) => x.name === f.name);
      return { name: f.name, label: field.label, options: fieldOptions(field, parties), value: req.query[f.name] || '' };
    });
    res.render('erp/list', {
      page: { title: `${mod.title} — ERP` },
      mod, rows, filters, q, showCancelled: req.query.cancelled === '1',
      columns: buildColumns(mod, parties),
      totals: mod.totals ? mod.totals(rows.filter((r) => !r.cancelled_at)) : [],
      balances: mod.key === 'ledger' ? (await ledgerBalances()).filter((b) => Math.abs(b.gold) > 0.0005 || Math.abs(b.silver) > 0.0005) : null,
      notice: req.query.saved ? 'Saved.' : null,
    });
  } catch (err) {
    next(err);
  }
});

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
  return { data, errors };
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

router.get('/m/:key/new', async (req, res, next) => {
  try {
    const mod = byKey[req.params.key];
    if (!mod) return res.status(404).send('Not found');
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const defaults = {};
    mod.fields.forEach((f) => {
      if (f.type === 'date' && f.required) defaults[f.name] = today;
      if (f.type === 'select' && f.required) defaults[f.name] = f.options[0].value;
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
    const cols = Object.keys(data);
    const row = await db.one(
      `INSERT INTO ${mod.table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      cols.map((c) => data[c])
    );
    await sec.audit(req, 'create', mod.key, row.id, data);
    res.redirect(`${req.baseUrl}/m/${mod.key}?saved=1`);
  } catch (err) {
    next(err);
  }
});

router.get('/m/:key/:id(\\d+)', async (req, res, next) => {
  try {
    const mod = byKey[req.params.key];
    if (!mod) return res.status(404).send('Not found');
    const row = await db.one(`SELECT * FROM ${mod.table} WHERE id = $1`, [req.params.id]);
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
    const before = await db.one(`SELECT * FROM ${mod.table} WHERE id = $1`, [req.params.id]);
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
    res.redirect(`${req.baseUrl}/m/${mod.key}?saved=1`);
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
    await db.query(`UPDATE ${mod.table} SET cancelled_at = now(), cancel_reason = $1, updated_at = now() WHERE id = $2 AND cancelled_at IS NULL`, [reason, req.params.id]);
    await sec.audit(req, 'cancel', mod.key, Number(req.params.id), { reason });
    res.redirect(`${req.baseUrl}/m/${mod.key}?saved=1`);
  } catch (err) {
    next(err);
  }
});

router.post('/m/:key/:id(\\d+)/restore', async (req, res, next) => {
  try {
    const mod = byKey[req.params.key];
    if (!mod) return res.status(404).send('Not found');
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
    res.render('erp/stock-list', { page: { title: 'Stock Checks — ERP' }, checks, notice: req.query.saved ? 'Saved.' : null });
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
    const [tally, auth] = await Promise.all([db.one(`SELECT value FROM erp_settings WHERE key = 'tally_url'`), authRow()]);
    res.render('erp/settings', {
      page: { title: 'Settings — ERP' }, tallyUrl: tally ? tally.value : '', recoveryLeft: (auth.recovery_hashes || []).length,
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
    res.render('erp/settings', { page: { title: 'Settings — ERP' }, tallyUrl: tally ? tally.value : '', recoveryLeft: codes.length, notice: null, error: null, codes });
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
      const rows = await db.many(`SELECT * FROM ${mod.table} ORDER BY id`);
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
