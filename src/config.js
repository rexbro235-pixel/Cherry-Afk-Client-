'use strict';

const path = require('path');
const crypto = require('crypto');

function intFromEnv(env, name, def, { min = -Infinity, max = Infinity } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a whole number (got "${raw}")`);
  return Math.min(max, Math.max(min, n));
}

function boolFromEnv(env, name, def) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

function listFromEnv(env, name) {
  const raw = env[name];
  if (!raw) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';

  let adminPassword = env.ADMIN_PASSWORD || '';
  let generatedPassword = false;
  if (!adminPassword) {
    if (production) {
      throw new Error(
        'ADMIN_PASSWORD is required in production. Set it as an environment variable (Render: Environment tab).'
      );
    }
    adminPassword = crypto.randomBytes(9).toString('base64url');
    generatedPassword = true;
  }
  if (adminPassword.length < 8) {
    throw new Error('ADMIN_PASSWORD must be at least 8 characters long.');
  }

  // If SESSION_SECRET is not set, derive one from the admin password. Sessions then survive
  // restarts, and changing the password automatically signs everyone out.
  const sessionSecret =
    env.SESSION_SECRET ||
    crypto.createHmac('sha256', 'cherry-afk-client:session').update(adminPassword).digest('hex');

  return {
    production,
    port: intFromEnv(env, 'PORT', 3000, { min: 1, max: 65535 }),
    host: env.HOST || '0.0.0.0',
    dataDir: path.resolve(env.DATA_DIR || path.join(__dirname, '..', 'data')),
    adminPassword,
    generatedPassword,
    sessionSecret,
    sessionHours: intFromEnv(env, 'SESSION_HOURS', 24, { min: 1, max: 24 * 30 }),

    // Limits
    maxAccounts: intFromEnv(env, 'MAX_ACCOUNTS', 50, { min: 1, max: 50 }),
    maxServers: intFromEnv(env, 'MAX_SERVERS', 50, { min: 1, max: 200 }),
    maxConnections: intFromEnv(env, 'MAX_CONNECTIONS', 3, { min: 1, max: 50 }),
    maxWsClients: intFromEnv(env, 'MAX_WS_CLIENTS', 20, { min: 1, max: 200 }),

    // Reconnect behaviour (only used when a connection has auto-reconnect enabled)
    reconnectMinDelaySec: intFromEnv(env, 'RECONNECT_MIN_DELAY_SEC', 30, { min: 10, max: 3600 }),
    reconnectMaxAttempts: intFromEnv(env, 'RECONNECT_MAX_ATTEMPTS', 5, { min: 1, max: 50 }),

    // Logging
    logBuffer: intFromEnv(env, 'LOG_BUFFER', 1000, { min: 100, max: 10000 }),
    logChat: boolFromEnv(env, 'LOG_CHAT', true),

    // Networking / safety
    allowPrivateHosts: boolFromEnv(env, 'ALLOW_PRIVATE_HOSTS', false),
    allowedOrigins: listFromEnv(env, 'ALLOWED_ORIGINS'),
  };
}

module.exports = { loadConfig };
