'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('./db');
const logger = require('../utils/logger');

/* ───────────────────── secret encryption ───────────────────── */

// ERP_ENCRYPTION_KEY is separate from the website's SETTINGS_ENCRYPTION_KEY.
function key() {
  const secret = process.env.ERP_ENCRYPTION_KEY;
  if (!secret) throw new Error('ERP_ENCRYPTION_KEY is not set.');
  return crypto.createHash('sha256').update(secret).digest();
}

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
}

function decrypt(payload) {
  const raw = Buffer.from(payload, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

/* ─────────────── TOTP (RFC 6238, authenticator apps) ─────────────── */

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of str.replace(/=+$/, '').toUpperCase()) {
    const idx = B32.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function newTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function totpAt(secret, counter) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 15;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1000000;
  return String(code).padStart(6, '0');
}

/**
 * Returns the matching time-step counter (allowing one step of clock drift
 * either way) or null. Callers must reject counters <= the last one used,
 * so a code can't be replayed.
 */
function verifyTotp(secret, code, now = Date.now()) {
  const clean = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean)) return null;
  const current = Math.floor(now / 1000 / 30);
  for (const c of [current, current - 1, current + 1]) {
    const expected = totpAt(secret, c);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(clean))) return c;
  }
  return null;
}

function otpauthUrl(secret) {
  const label = encodeURIComponent('Bansal ERP:owner');
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent('Bansal ERP')}&digits=6&period=30`;
}

/* ───────────────────── recovery codes ───────────────────── */

function newRecoveryCodes(n = 10) {
  return Array.from({ length: n }, () => {
    const raw = crypto.randomBytes(5).toString('hex').toUpperCase(); // 10 hex chars
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
}

function normaliseRecovery(code) {
  return String(code || '').toUpperCase().replace(/[^0-9A-F]/g, '');
}

async function hashRecoveryCodes(codes) {
  return Promise.all(codes.map((c) => bcrypt.hash(normaliseRecovery(c), 10)));
}

/* ───────────────────── misc helpers ───────────────────── */

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a || '')).digest();
  const hb = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(ha, hb);
}

async function audit(req, action, entity, entityId, details) {
  try {
    await db.query(
      'INSERT INTO erp_audit (action, entity, entity_id, details, ip) VALUES ($1, $2, $3, $4, $5)',
      [action, entity || null, entityId || null, details ? JSON.stringify(details) : null, req ? req.ip : null]
    );
  } catch (err) {
    logger.error('erp audit: failed to write', err.message);
  }
}

module.exports = {
  encrypt,
  decrypt,
  newTotpSecret,
  totpAt,
  verifyTotp,
  otpauthUrl,
  newRecoveryCodes,
  normaliseRecovery,
  hashRecoveryCodes,
  safeEqual,
  audit,
};
