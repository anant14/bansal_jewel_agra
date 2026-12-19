'use strict';

const logger = require('../utils/logger');

/**
 * The private ERP is mounted at a secret path (ERP_PATH) and only when all
 * of its settings are present; otherwise it doesn't exist at all (404).
 */

const PATH = process.env.ERP_PATH || '';
const enabled = Boolean(
  /^\/[a-z0-9-]{12,}$/i.test(PATH) && process.env.ERP_DATABASE_URL && process.env.ERP_ENCRYPTION_KEY
);

function mount(app) {
  if (!enabled) {
    if (PATH || process.env.ERP_DATABASE_URL) {
      logger.warn('erp: not enabled — needs ERP_PATH (/something-long), ERP_DATABASE_URL and ERP_ENCRYPTION_KEY');
    }
    return;
  }
  app.use(PATH, require('./router'));
  logger.info('erp: enabled');
}

async function prepare() {
  if (!enabled) return;
  try {
    await require('./db').migrate();
  } catch (err) {
    logger.error('erp: database setup failed', err.message);
  }
}

module.exports = { enabled, mount, prepare };
