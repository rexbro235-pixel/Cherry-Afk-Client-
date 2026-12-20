'use strict';

const path = require('path');
const express = require('express');
const {
  HttpError,
  assertId,
  parseAccountInput,
  parseServerInput,
  parseConnectInput,
} = require('./validators');
const { RateLimiter } = require('./auth');
const pkg = require('../package.json');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function createApp({ config, store, logger, manager, statusChecker, auth, notifyDataChanged = () => {} }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Render and most hosts terminate TLS in front of the app

  // ------------------------------------------------------------ security headers
  app.use((req, res, next) => {
    const host = String(req.headers.host || '').replace(/[^a-zA-Z0-9.\-:[\]]/g, '');
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' data:",
        `connect-src 'self' ws://${host} wss://${host}`,
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join('; ')
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    next();
  });

  // ----------------------------------------------------------------- helpers
  const generalLimiter = new RateLimiter({ windowMs: 60_000, max: 300 });
  const heavyLimiter = new RateLimiter({ windowMs: 60_000, max: 30 });
  const liveLimiter = new RateLimiter({ windowMs: 60_000, max: 240 });
  const loginLimiter = new RateLimiter({ windowMs: 15 * 60_000, max: 10 });

  function limit(limiter) {
    return (req, res, next) => {
      const r = limiter.hit(req.ip || 'unknown');
      if (!r.allowed) {
        res.setHeader('Retry-After', String(r.retryAfterSec));
        return next(new HttpError(429, `Too many requests. Try again in ${r.retryAfterSec}s.`));
      }
      return next();
    };
  }

  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    if (config.allowedOrigins.includes(origin)) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  // Cross-site request protection: SameSite=Strict cookie + same-origin check + custom header.
  function csrf(req, res, next) {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    if (!sameOrigin(req) || req.get('x-requested-with') !== 'cherry-client') {
      return next(new HttpError(403, 'Request blocked by cross-site protection. Reload the page and try again.'));
    }
    return next();
  }

  // Saved join commands may contain a server password, so they are never sent to the browser.
  const publicAccount = (a) => {
    const { joinCommands, ...rest } = a;
    return {
      ...rest,
      joinCommandCount: Array.isArray(joinCommands) ? joinCommands.length : 0,
      authCache: a.type === 'microsoft' ? store.hasAuthCache(a.id) : false,
    };
  };

  function buildState() {
    return {
      version: pkg.version,
      accounts: store.listAccounts().map(publicAccount),
      servers: store.listServers(),
      connections: manager.listConnections(),
      pendingAuth: manager.listPendingAuth(),
      limits: {
        maxAccounts: config.maxAccounts,
        maxServers: config.maxServers,
        maxConnections: config.maxConnections,
        reconnectMaxAttempts: config.reconnectMaxAttempts,
        reconnectMinDelaySec: config.reconnectMinDelaySec,
      },
    };
  }

  // -------------------------------------------------------------------- API
  const api = express.Router();

  api.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  api.get('/health', (req, res) => res.json({ ok: true, version: pkg.version }));

  api.use(limit(generalLimiter));
  api.use(express.json({ limit: '16kb' }));
  api.use(csrf);

  api.get('/session', (req, res) => res.json({ authenticated: Boolean(auth.verifyRequest(req)) }));

  api.post('/login', (req, res, next) => {
    const key = req.ip || 'unknown';
    const r = loginLimiter.hit(key);
    if (!r.allowed) {
      res.setHeader('Retry-After', String(r.retryAfterSec));
      return next(new HttpError(429, `Too many sign-in attempts. Try again in ${Math.ceil(r.retryAfterSec / 60)} minute(s).`));
    }
    const password = req.body && req.body.password;
    if (!auth.checkPassword(password)) return next(new HttpError(401, 'Incorrect password.'));
    loginLimiter.reset(key);
    res.setHeader('Set-Cookie', auth.sessionCookie(req, auth.issueToken()));
    return res.json({ ok: true });
  });

  api.post('/logout', (req, res) => {
    res.setHeader('Set-Cookie', auth.clearCookie(req));
    res.json({ ok: true });
  });

  // Everything below needs a signed-in session.
  api.use(auth.requireAuth);

  api.get('/state', (req, res) => res.json(buildState()));

  // ---- logs
  api.get('/logs', (req, res) => {
    const n = Number.parseInt(req.query.limit, 10);
    res.json({ logs: logger.list(Number.isFinite(n) ? n : 500) });
  });
  api.delete('/logs', (req, res) => {
    logger.clear();
    res.json({ ok: true });
  });

  // ---- accounts
  api.post('/accounts', wrap(async (req, res) => {
    const input = parseAccountInput(req.body);
    const account = store.addAccount(input);
    logger.info(`Account added: ${account.name} (${account.type}).`);
    notifyDataChanged();
    res.status(201).json({ account: publicAccount(account) });
  }));

  api.put('/accounts/:id', wrap(async (req, res) => {
    const id = assertId(req.params.id);
    const existing = store.getAccount(id);
    if (!existing) throw new HttpError(404, 'Account not found.');
    if (manager.isAccountBusy(id)) throw new HttpError(409, 'Disconnect this account before editing it.');
    const input = parseAccountInput(req.body, existing);
    const account = store.updateAccount(id, { name: input.name, note: input.note, joinCommands: input.joinCommands });
    logger.info(`Account updated: ${account.name}.`);
    notifyDataChanged();
    res.json({ account: publicAccount(account) });
  }));

  api.delete('/accounts/:id', wrap(async (req, res) => {
    const id = assertId(req.params.id);
    const existing = store.getAccount(id);
    if (!existing) throw new HttpError(404, 'Account not found.');
    if (manager.isAccountBusy(id)) throw new HttpError(409, 'Disconnect this account before deleting it.');
    manager.dismissEnded((s) => s.accountId === id);
    store.deleteAccount(id);
    logger.info(`Account deleted: ${existing.name}.`);
    notifyDataChanged();
    res.json({ ok: true });
  }));

  api.post('/accounts/:id/signin', wrap(async (req, res) => {
    const id = assertId(req.params.id);
    res.status(202).json(manager.startSignIn(id));
  }));

  api.post('/accounts/:id/signin/cancel', wrap(async (req, res) => {
    manager.cancelSignIn(assertId(req.params.id));
    res.json({ ok: true });
  }));

  api.post('/accounts/:id/signout', wrap(async (req, res) => {
    manager.signOut(assertId(req.params.id));
    notifyDataChanged();
    res.json({ ok: true });
  }));

  // ---- servers (the static "status" route must come before "/:id")
  api.get('/servers/status', limit(heavyLimiter), wrap(async (req, res) => {
    const statuses = await statusChecker.checkAll(store.listServers(), { force: req.query.force === '1' });
    res.json({ statuses });
  }));

  api.get('/servers/:id/status', limit(heavyLimiter), wrap(async (req, res) => {
    const server = store.getServer(assertId(req.params.id));
    if (!server) throw new HttpError(404, 'Server not found.');
    const status = await statusChecker.check(server, { force: req.query.force === '1' });
    res.json({ status });
  }));

  api.post('/servers', wrap(async (req, res) => {
    const input = parseServerInput(req.body, { allowPrivate: config.allowPrivateHosts });
    const server = store.addServer(input);
    logger.info(`Server added: ${server.name} (${server.host}:${server.port}).`);
    notifyDataChanged();
    res.status(201).json({ server });
  }));

  api.put('/servers/:id', wrap(async (req, res) => {
    const id = assertId(req.params.id);
    if (!store.getServer(id)) throw new HttpError(404, 'Server not found.');
    if (manager.isServerBusy(id)) throw new HttpError(409, 'Disconnect the accounts using this server before editing it.');
    const input = parseServerInput(req.body, { allowPrivate: config.allowPrivateHosts });
    const server = store.updateServer(id, input);
    logger.info(`Server updated: ${server.name}.`);
    notifyDataChanged();
    res.json({ server });
  }));

  api.delete('/servers/:id', wrap(async (req, res) => {
    const id = assertId(req.params.id);
    const existing = store.getServer(id);
    if (!existing) throw new HttpError(404, 'Server not found.');
    if (manager.isServerBusy(id)) throw new HttpError(409, 'Disconnect the accounts using this server before deleting it.');
    manager.dismissEnded((s) => s.serverId === id);
    store.deleteServer(id);
    logger.info(`Server deleted: ${existing.name}.`);
    notifyDataChanged();
    res.json({ ok: true });
  }));

  // ---- connections
  api.get('/connections', (req, res) => res.json({ connections: manager.listConnections() }));

  api.post('/connections', limit(heavyLimiter), wrap(async (req, res) => {
    const { accountId, serverId, autoReconnect } = parseConnectInput(req.body);
    const connection = await manager.connect(accountId, serverId, { autoReconnect });
    res.status(202).json({ connection });
  }));

  api.delete('/connections/:accountId', wrap(async (req, res) => {
    const result = manager.disconnect(assertId(req.params.accountId));
    res.json({ ok: true, ...result });
  }));

  // ---- live control of an online connection
  const liveId = (req) => assertId(req.params.accountId);
  api.get('/connections/:accountId/chat', limit(liveLimiter), wrap(async (req, res) => {
    res.json({ chat: manager.getChat(liveId(req)) });
  }));
  api.post('/connections/:accountId/chat', limit(liveLimiter), wrap(async (req, res) => {
    res.json(manager.sendChat(liveId(req), req.body && req.body.text));
  }));
  api.get('/connections/:accountId/details', limit(liveLimiter), wrap(async (req, res) => {
    res.json(manager.getDetails(liveId(req)));
  }));
  api.get('/connections/:accountId/inventory', limit(liveLimiter), wrap(async (req, res) => {
    res.json({ inventory: manager.getInventory(liveId(req)) });
  }));
  api.post('/connections/:accountId/inventory', limit(liveLimiter), wrap(async (req, res) => {
    res.json({ inventory: await manager.inventoryAction(liveId(req), req.body) });
  }));
  api.post('/connections/:accountId/move', limit(liveLimiter), wrap(async (req, res) => {
    res.json(manager.move(liveId(req), req.body));
  }));
  api.post('/connections/:accountId/look', limit(liveLimiter), wrap(async (req, res) => {
    res.json(manager.look(liveId(req), req.body));
  }));
  api.get('/connections/:accountId/map', limit(liveLimiter), wrap(async (req, res) => {
    res.json(manager.getMap(liveId(req), req.query.radius));
  }));

  api.use((req, res, next) => next(new HttpError(404, 'Not found.')));
  app.use('/api', api);

  // ------------------------------------------------------------ static files
  app.use(
    express.static(path.join(__dirname, '..', 'public'), {
      index: 'index.html',
      dotfiles: 'ignore',
      maxAge: config.production ? '5m' : 0,
    })
  );

  // ----------------------------------------------------------------- errors
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message, code: err.code || null });
    }
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body is not valid JSON.' });
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body is too large.' });
    logger.error(`Unexpected server error: ${err && err.message ? err.message : err}`);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  });

  return app;
}

module.exports = { createApp };
