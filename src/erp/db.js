'use strict';

const { Pool, types } = require('pg');
const logger = require('../utils/logger');

/**
 * The private ERP lives in its own Neon project (ERP_DATABASE_URL), fully
 * separate from the website database, so nothing on the public side —
 * not even the website's own credentials — can reach it.
 */

// Return NUMERIC as JS numbers (weights/amounts fit comfortably) and DATE
// as the plain 'YYYY-MM-DD' string, so no timezone ever shifts a date.
types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
types.setTypeParser(1082, (v) => v);

const pool = new Pool({
  connectionString: process.env.ERP_DATABASE_URL,
  max: 4,
  idleTimeoutMillis: 30000,
});
pool.on('error', (err) => logger.error('erp db: idle client error', err.message));

function query(text, params) {
  return pool.query(text, params);
}

async function one(text, params) {
  const { rows } = await pool.query(text, params);
  return rows[0] || null;
}

async function many(text, params) {
  const { rows } = await pool.query(text, params);
  return rows;
}

// Append-only list: never edit an applied migration, add a new one.
const MIGRATIONS = [
  {
    id: '001_init',
    sql: `
      CREATE TABLE erp_auth (
        id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        password_hash TEXT NOT NULL,
        totp_secret_enc TEXT NOT NULL,
        totp_last_counter BIGINT NOT NULL DEFAULT 0,
        recovery_hashes JSONB NOT NULL DEFAULT '[]',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_login_at TIMESTAMPTZ
      );

      CREATE TABLE erp_audit (
        id BIGSERIAL PRIMARY KEY,
        at TIMESTAMPTZ NOT NULL DEFAULT now(),
        action TEXT NOT NULL,
        entity TEXT,
        entity_id BIGINT,
        details JSONB,
        ip TEXT
      );
      CREATE INDEX erp_audit_at_idx ON erp_audit (at DESC);

      CREATE TABLE erp_settings (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      -- Common columns: soft-cancel only (nothing is ever hard-deleted).
      CREATE TABLE erp_parties (
        id BIGSERIAL PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        firm TEXT,
        phone TEXT,
        category TEXT,
        area TEXT,
        state TEXT,
        whatsapp TEXT,
        remark TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        cancelled_at TIMESTAMPTZ,
        cancel_reason TEXT
      );
      CREATE INDEX erp_parties_kind_idx ON erp_parties (kind);

      CREATE TABLE erp_metal_moves (
        id BIGSERIAL PRIMARY KEY,
        move_date DATE NOT NULL,
        party_id BIGINT REFERENCES erp_parties(id),
        direction TEXT NOT NULL,
        metal TEXT NOT NULL DEFAULT 'gold',
        item TEXT,
        quantity INT,
        weight NUMERIC(12,3) NOT NULL,
        purity NUMERIC(6,2),
        rate NUMERIC(14,2),
        amount NUMERIC(14,2),
        note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        cancelled_at TIMESTAMPTZ,
        cancel_reason TEXT
      );
      CREATE INDEX erp_metal_moves_date_idx ON erp_metal_moves (move_date DESC);

      CREATE TABLE erp_approvals (
        id BIGSERIAL PRIMARY KEY,
        salesman_id BIGINT NOT NULL REFERENCES erp_parties(id),
        issue_date DATE NOT NULL,
        item TEXT NOT NULL,
        quantity INT,
        weight NUMERIC(12,3) NOT NULL,
        rate NUMERIC(14,2),
        status TEXT NOT NULL DEFAULT 'out',
        return_date DATE,
        returned_weight NUMERIC(12,3),
        note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        cancelled_at TIMESTAMPTZ,
        cancel_reason TEXT
      );

      CREATE TABLE erp_orders (
        id BIGSERIAL PRIMARY KEY,
        order_kind TEXT NOT NULL DEFAULT 'vendor',
        order_date DATE,
        vendor_id BIGINT REFERENCES erp_parties(id),
        customer TEXT,
        item TEXT NOT NULL,
        weight TEXT,
        quantity INT,
        status TEXT NOT NULL DEFAULT 'pending',
        received_date DATE,
        note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        cancelled_at TIMESTAMPTZ,
        cancel_reason TEXT
      );

      CREATE TABLE erp_repairs (
        id BIGSERIAL PRIMARY KEY,
        karigar_id BIGINT NOT NULL REFERENCES erp_parties(id),
        given_date DATE NOT NULL,
        weight NUMERIC(12,3) NOT NULL,
        purity NUMERIC(6,2),
        purpose TEXT,
        status TEXT NOT NULL DEFAULT 'out',
        return_date DATE,
        returned_weight NUMERIC(12,3),
        note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        cancelled_at TIMESTAMPTZ,
        cancel_reason TEXT
      );

      CREATE TABLE erp_vendor_rates (
        id BIGSERIAL PRIMARY KEY,
        vendor_id BIGINT NOT NULL REFERENCES erp_parties(id),
        item TEXT NOT NULL,
        rate NUMERIC(14,2),
        note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        cancelled_at TIMESTAMPTZ,
        cancel_reason TEXT
      );

      CREATE TABLE erp_payal_sales (
        id BIGSERIAL PRIMARY KEY,
        sale_date DATE,
        customer TEXT NOT NULL,
        weight NUMERIC(12,3),
        quantity INT,
        rate NUMERIC(14,2),
        amount NUMERIC(14,2),
        old_silver TEXT,
        note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        cancelled_at TIMESTAMPTZ,
        cancel_reason TEXT
      );

      CREATE TABLE erp_rent (
        id BIGSERIAL PRIMARY KEY,
        tenant_id BIGINT NOT NULL REFERENCES erp_parties(id),
        received_date DATE NOT NULL,
        period_upto DATE,
        amount NUMERIC(14,2) NOT NULL,
        note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        cancelled_at TIMESTAMPTZ,
        cancel_reason TEXT
      );

      CREATE TABLE erp_stock_items (
        id BIGSERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        purity TEXT,
        note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        cancelled_at TIMESTAMPTZ,
        cancel_reason TEXT
      );

      CREATE TABLE erp_stock_checks (
        id BIGSERIAL PRIMARY KEY,
        check_date DATE NOT NULL,
        note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        cancelled_at TIMESTAMPTZ,
        cancel_reason TEXT
      );

      CREATE TABLE erp_stock_check_lines (
        id BIGSERIAL PRIMARY KEY,
        check_id BIGINT NOT NULL REFERENCES erp_stock_checks(id),
        item_id BIGINT NOT NULL REFERENCES erp_stock_items(id),
        quantity INT,
        weight NUMERIC(12,3),
        matched BOOLEAN,
        line_date DATE,
        note TEXT,
        UNIQUE (check_id, item_id)
      );

      CREATE TABLE erp_box_checks (
        id BIGSERIAL PRIMARY KEY,
        check_date DATE NOT NULL,
        box1 NUMERIC(12,3),
        box2 NUMERIC(12,3),
        box3 NUMERIC(12,3),
        box4 NUMERIC(12,3),
        box5 NUMERIC(12,3),
        note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        cancelled_at TIMESTAMPTZ,
        cancel_reason TEXT
      );
    `,
  },
  {
    // Metal Ledger becomes Daily Activity: every kind of day-to-day entry,
    // including purchases made for a client with the rate sold at.
    id: '002_daily_activity',
    sql: `
      ALTER TABLE erp_metal_moves
        ADD COLUMN activity TEXT,
        ADD COLUMN client TEXT,
        ADD COLUMN rate_unit TEXT,
        ADD COLUMN sale_rate NUMERIC(14,2),
        ADD COLUMN sale_amount NUMERIC(14,2),
        ADD COLUMN pay_mode TEXT,
        ALTER COLUMN direction DROP NOT NULL,
        ALTER COLUMN metal DROP NOT NULL,
        ALTER COLUMN metal DROP DEFAULT,
        ALTER COLUMN weight DROP NOT NULL;
      UPDATE erp_metal_moves SET activity = CASE WHEN direction = 'in' THEN 'receive' ELSE 'issue' END WHERE activity IS NULL;
      ALTER TABLE erp_metal_moves ALTER COLUMN activity SET NOT NULL;
      CREATE INDEX erp_metal_moves_activity_idx ON erp_metal_moves (activity);
    `,
  },
  {
    // Factory orders are grouped by item type (chain, ring, tops ...).
    id: '003_order_category',
    sql: `
      ALTER TABLE erp_orders ADD COLUMN category TEXT;
      UPDATE erp_orders SET category = CASE
        WHEN item ILIKE '%ms pend%' THEN 'MS Pendal'
        WHEN item ILIKE '%chain%' THEN 'Chain'
        WHEN item ILIKE '%ring%' THEN 'Ring'
        WHEN item ILIKE '%tops%' THEN 'Tops'
        WHEN item ILIKE '%jhumk%' THEN 'Jhumki'
        WHEN item ILIKE '%pend%' THEN 'Pendal'
        WHEN item ILIKE '%set%' THEN 'Set'
        ELSE 'Other' END
      WHERE order_kind = 'vendor';
    `,
  },
  {
    // Repairs: track whether each entry is also made in the main software.
    // (Return date / weight columns stay in the table but are no longer used.)
    id: '004_repair_in_main',
    sql: `ALTER TABLE erp_repairs ADD COLUMN in_main TEXT NOT NULL DEFAULT 'no';`,
  },
  {
    // Which staff member sold which item, with its gold weight.
    id: '005_staff_sales',
    sql: `
      CREATE TABLE erp_staff_sales (
        id BIGSERIAL PRIMARY KEY,
        sale_date DATE NOT NULL,
        staff_id BIGINT NOT NULL REFERENCES erp_parties(id),
        item TEXT NOT NULL,
        weight NUMERIC(12,3) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        cancelled_at TIMESTAMPTZ,
        cancel_reason TEXT
      );
      CREATE INDEX erp_staff_sales_date_idx ON erp_staff_sales (sale_date DESC);
    `,
  },
  {
    // Passkeys: log in / unlock stock with the device's face or fingerprint
    // unlock (Face ID, Android face unlock, Windows Hello). Only the public
    // key is stored; the face never leaves the device.
    id: '006_passkeys',
    sql: `
      CREATE TABLE erp_passkeys (
        id BIGSERIAL PRIMARY KEY,
        credential_id TEXT NOT NULL UNIQUE,
        public_key TEXT NOT NULL,
        counter BIGINT NOT NULL DEFAULT 0,
        transports JSONB NOT NULL DEFAULT '[]',
        name TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_used_at TIMESTAMPTZ
      );
    `,
  },
];

async function migrate() {
  await pool.query(`CREATE TABLE IF NOT EXISTS erp_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  const done = new Set((await many('SELECT id FROM erp_migrations')).map((r) => r.id));
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(m.sql);
      await client.query('INSERT INTO erp_migrations (id) VALUES ($1)', [m.id]);
      await client.query('COMMIT');
      logger.info(`erp db: applied migration ${m.id}`);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}

module.exports = { pool, query, one, many, migrate };
