'use strict';

const EventEmitter = require('events');
const { HttpError, checkHostAllowed } = require('./validators');
const { flattenChat, classifyError, isBanMessage, isAfkKick } = require('./text');

const ACTIVE = new Set(['connecting', 'authenticating', 'online', 'reconnecting']);

const CONNECT_TIMEOUT_MS = 45_000; // time allowed to reach "spawned" (not counted while waiting for Microsoft sign-in)
const MSA_GRACE_MS = 60_000; // extra time after a device code expires before giving up
const END_FALLBACK_MS = 3_000; // if the library never emits "end" after we abort, finish ourselves
const MAX_BACKOFF_MS = 10 * 60_000;
const STABLE_MS = 10 * 60_000; // an online session this long resets the reconnect counter
const CHAT_PER_MINUTE = 30;
const DEFAULT_MSA_URI = 'https://www.microsoft.com/link';

function safeEnd(bot) {
  try {
    bot.end('cherry-afk-client: disconnect');
  } catch {
    /* already closed */
  }
}

/**
 * Owns every Mineflayer bot. All statuses are derived from real library events:
 *  connecting     -> createBot() called, waiting for the server to accept the login and spawn us
 *  authenticating -> Microsoft device-code sign-in is waiting for the user
 *  online         -> Mineflayer emitted "spawn" (we are really in the world)
 *  reconnecting   -> connection ended, an automatic retry is scheduled (only if enabled)
 *  disconnected   -> a logged-in session ended (reason kept in "error")
 *  error          -> we never got in (reason kept in "error")
 */
class BotManager extends EventEmitter {
  constructor({ store, logger, config, deps }) {
    super();
    this.store = store;
    this.logger = logger;
    this.config = config;
    this.injected = deps || null;
    this._deps = null;
    this.sessions = new Map(); // accountId -> session
    this.pendingAuth = new Map(); // accountId -> device-code info
    this.signingIn = new Map(); // accountId -> { cancelled }
    this.shuttingDown = false;
  }

  // ------------------------------------------------------------------ setup

  _load() {
    if (this._deps) return this._deps;
    if (this.injected) {
      this._deps = this.injected;
      return this._deps;
    }
    try {
      const mineflayer = require('mineflayer');
      const { Authflow, Titles } = require('prismarine-auth');
      this._deps = { createBot: mineflayer.createBot, Authflow, Titles };
    } catch (err) {
      throw new HttpError(500, `Minecraft libraries are not installed: ${err.message}`);
    }
    return this._deps;
  }

  // Used both when connecting and when signing in, so both share the same token cache.
  _authOptions(deps) {
    return { flow: 'live', authTitle: deps.Titles.MinecraftNintendoSwitch, deviceType: 'Nintendo' };
  }

  // -------------------------------------------------------------- snapshots

  isActive(session) {
    return ACTIVE.has(session.status);
  }

  _activeCount() {
    let n = 0;
    for (const s of this.sessions.values()) if (this.isActive(s)) n += 1;
    return n;
  }

  snapshot(s) {
    const pending = this.pendingAuth.get(s.accountId);
    return {
      accountId: s.accountId,
      serverId: s.serverId,
      accountName: s.accountName,
      accountType: s.accountType,
      serverName: s.serverName,
      host: s.host,
      port: s.port,
      status: s.status,
      error: s.error,
      username: s.username,
      since: s.statusSince,
      startedAt: s.startedAt,
      autoReconnect: s.autoReconnect,
      attempt: s.attemptNo,
      maxAttempts: this.config.reconnectMaxAttempts,
      nextRetryAt: s.nextRetryAt,
      auth: pending && pending.expiresAt > Date.now() ? { ...pending } : null,
    };
  }

  listConnections() {
    return [...this.sessions.values()]
      .map((s) => this.snapshot(s))
      .sort((a, b) => a.accountName.localeCompare(b.accountName));
  }

  listPendingAuth() {
    const now = Date.now();
    return [...this.pendingAuth.values()].filter((p) => p.expiresAt > now).map((p) => ({ ...p }));
  }

  isAccountBusy(accountId) {
    const s = this.sessions.get(accountId);
    return Boolean((s && this.isActive(s)) || this.signingIn.has(accountId));
  }

  isServerBusy(serverId) {
    for (const s of this.sessions.values()) if (s.serverId === serverId && this.isActive(s)) return true;
    return false;
  }

  _setStatus(session, status, error = null) {
    session.status = status;
    session.error = error;
    session.statusSince = Date.now();
    this.emit('connection', this.snapshot(session));
  }

  _src(session) {
    return { source: session.accountName, accountId: session.accountId };
  }

  // --------------------------------------------------------------- pending auth

  _setPending(accountId, source, data) {
    const account = this.store.getAccount(accountId);
    let uri = String((data && (data.verification_uri || data.verificationUri)) || DEFAULT_MSA_URI);
    if (!/^https:\/\//i.test(uri)) uri = DEFAULT_MSA_URI;
    const expiresInSec = Number(data && (data.expires_in || data.expiresIn)) || 900;
    const entry = {
      accountId,
      accountName: account ? account.name : 'account',
      source,
      userCode: String((data && (data.user_code || data.userCode)) || ''),
      verificationUri: uri,
      expiresAt: Date.now() + expiresInSec * 1000,
    };
    this.pendingAuth.set(accountId, entry);
    this.emit('auth', { accountId, pending: { ...entry }, result: null });
    return entry;
  }

  _clearPending(accountId, result = null) {
    const had = this.pendingAuth.delete(accountId);
    if (had || result) this.emit('auth', { accountId, pending: null, result });
  }

  // ---------------------------------------------------------------- connect

  async connect(accountId, serverId, { autoReconnect = false } = {}) {
    if (this.shuttingDown) throw new HttpError(503, 'The server is shutting down.');
    const account = this.store.getAccount(accountId);
    if (!account) throw new HttpError(404, 'Account not found.');
    const server = this.store.getServer(serverId);
    if (!server) throw new HttpError(404, 'Server not found.');

    await checkHostAllowed(server.host, server.port, this.config.allowPrivateHosts);

    // Everything below is synchronous so two quick clicks cannot both pass the checks.
    const existing = this.sessions.get(accountId);
    if (existing && this.isActive(existing)) {
      throw new HttpError(409, 'This account already has an active connection. Disconnect it first.');
    }
    if (this.signingIn.has(accountId)) {
      throw new HttpError(409, 'A Microsoft sign-in is in progress for this account. Finish or cancel it first.');
    }
    if (this._activeCount() >= this.config.maxConnections) {
      throw new HttpError(
        409,
        `Connection limit reached (${this.config.maxConnections}). Disconnect another account first, or raise MAX_CONNECTIONS if your host has the resources.`,
        'CONNECTION_LIMIT'
      );
    }

    const session = {
      accountId,
      serverId,
      accountName: account.name,
      accountType: account.type,
      serverName: server.name,
      host: server.host,
      port: server.port,
      autoReconnect: Boolean(autoReconnect),
      status: 'connecting',
      error: null,
      username: null,
      statusSince: Date.now(),
      startedAt: Date.now(),
      onlineSince: null,
      bot: null,
      attemptId: 0,
      attemptNo: 0,
      nextRetryAt: null,
      manualStop: false,
      loggedIn: false,
      spawned: false,
      fatal: false,
      lastKick: '',
      lastError: '',
      connectTimer: null,
      fallbackTimer: null,
      retryTimer: null,
      chatWindowStart: 0,
      chatCount: 0,
      chatThrottleLogged: false,
      chat: [],
      chatSeq: 0,
      lastSentAt: 0,
      joinTimers: [],
      ctlTimers: {},
      mapCache: null,
    };
    this.sessions.set(accountId, session);
    this._startBot(session);
    return this.snapshot(session);
  }

  _clearTimers(session) {
    this._clearJoinTimers(session);
    for (const key of ['connectTimer', 'fallbackTimer', 'retryTimer']) {
      if (session[key]) {
        clearTimeout(session[key]);
        session[key] = null;
      }
    }
  }

  _startBot(session) {
    const account = this.store.getAccount(session.accountId);
    const server = this.store.getServer(session.serverId);
    if (!account || !server) {
      this._finish(session, 'error', 'The account or server profile no longer exists.');
      return;
    }
    let deps;
    try {
      deps = this._load();
    } catch (err) {
      this._finish(session, 'error', err.message);
      return;
    }

    const attemptId = ++session.attemptId;
    session.loggedIn = false;
    session.spawned = false;
    session.fatal = false;
    session.lastKick = '';
    session.lastError = '';
    session.nextRetryAt = null;
    session.accountName = account.name;
    session.serverName = server.name;
    session.host = server.host;
    session.port = server.port;
    this._setStatus(session, 'connecting');

    const isMs = account.type === 'microsoft';
    const options = {
      host: server.host,
      port: server.port,
      username: isMs ? account.id : account.name, // for Microsoft this is only the token-cache key
      auth: isMs ? 'microsoft' : 'offline',
      viewDistance: 'tiny', // keep memory/CPU use low
      checkTimeoutInterval: 60_000,
    };
    if (server.version) options.version = server.version;
    if (isMs) {
      Object.assign(options, this._authOptions(deps));
      options.profilesFolder = this.store.authDir(account.id);
      options.onMsaCode = (data) => this._onMsaCode(session, attemptId, data);
    }

    this.logger.info(
      `Connecting to ${server.host}:${server.port} as ${isMs ? `Microsoft account "${account.name}"` : account.name}` +
        (session.attemptNo ? ` (retry ${session.attemptNo}/${this.config.reconnectMaxAttempts})` : '') +
        '...',
      this._src(session)
    );

    let bot;
    try {
      bot = deps.createBot(options);
    } catch (err) {
      const c = classifyError(err);
      this.logger.error(c.message, this._src(session));
      this._finish(session, 'error', c.message);
      return;
    }
    session.bot = bot;
    this._armConnectTimer(session, attemptId, CONNECT_TIMEOUT_MS);
    this._wire(session, bot, attemptId);
  }

  _armConnectTimer(session, attemptId, ms) {
    if (session.connectTimer) clearTimeout(session.connectTimer);
    session.connectTimer = setTimeout(() => {
      session.connectTimer = null;
      if (session.attemptId !== attemptId || !session.bot) return;
      session.lastError = 'Timed out before the server let us in.';
      this._abortAttempt(session, session.bot, attemptId);
    }, ms);
    if (session.connectTimer.unref) session.connectTimer.unref();
  }

  _abortAttempt(session, bot, attemptId) {
    safeEnd(bot);
    if (session.fallbackTimer) clearTimeout(session.fallbackTimer);
    session.fallbackTimer = setTimeout(() => {
      session.fallbackTimer = null;
      this._onEnd(session, bot, attemptId, session.lastError);
    }, END_FALLBACK_MS);
    if (session.fallbackTimer.unref) session.fallbackTimer.unref();
  }

  _onMsaCode(session, attemptId, data) {
    if (session.attemptId !== attemptId || session.manualStop) return;
    const entry = this._setPending(session.accountId, 'connect', data);
    this._setStatus(session, 'authenticating');
    this._armConnectTimer(session, attemptId, Math.max(30_000, entry.expiresAt - Date.now()) + MSA_GRACE_MS);
    this.logger.info('Microsoft sign-in required. Open the sign-in box at the top of the dashboard.', this._src(session));
  }

  _wire(session, bot, attemptId) {
    const live = () => session.bot === bot && session.attemptId === attemptId;
    const src = () => this._src(session);

    bot.on('error', (err) => {
      if (!live()) return;
      const c = classifyError(err);
      session.lastError = c.message;
      if (c.fatal) session.fatal = true;
      this.logger.error(c.message, src());
      // Some failures (refused connection, auth errors) are not always followed by "end".
      if (!session.loggedIn) this._abortAttempt(session, bot, attemptId);
    });

    bot.once('login', () => {
      if (!live()) return safeEnd(bot); // a stale attempt must never stay connected unseen
      session.loggedIn = true;
      this._clearPending(session.accountId);
      this.logger.info(`Server accepted the login${bot.username ? ` as ${bot.username}` : ''}. Waiting for spawn...`, src());
    });

    bot.on('spawn', () => {
      if (!live()) return safeEnd(bot);
      if (session.spawned) {
        this.logger.info('Respawned.', src());
        return;
      }
      session.spawned = true;
      session.onlineSince = Date.now();
      session.username = bot.username || null;
      if (session.connectTimer) {
        clearTimeout(session.connectTimer);
        session.connectTimer = null;
      }
      this._setStatus(session, 'online');
      this.logger.success(
        `Online on ${session.host}:${session.port} as ${bot.username}` + (bot.version ? ` (Minecraft ${bot.version}).` : '.'),
        src()
      );
      this._onOnline(session, bot);
      if (session.accountType === 'microsoft') {
        try {
          this.store.updateAccount(session.accountId, { profileName: bot.username, authenticatedAt: Date.now() });
          this.emit('accounts-changed');
        } catch {
          /* account was deleted while connecting */
        }
      }
    });

    bot.on('kicked', (reason) => {
      if (!live()) return;
      const text = flattenChat(reason) || 'Kicked by the server (no reason given).';
      session.lastKick = `Kicked: ${text}`;
      this.logger.warn(session.lastKick, src());
      if (isBanMessage(text)) {
        session.fatal = true;
        this.logger.warn('This looks like a ban or whitelist block, so automatic reconnect is disabled for this connection.', src());
      } else if (isAfkKick(text)) {
        session.fatal = true;
        this.logger.warn('The server kicked this account for being idle. Not reconnecting automatically: this client does not work around AFK rules.', src());
      }
    });

    bot.on('death', () => {
      if (live()) this.logger.warn('The bot died.', src());
    });

    bot.on('end', (reason) => this._onEnd(session, bot, attemptId, reason));
    bot.on('messagestr', (msg, position) => {
      if (live()) this._recordChat(session, msg, position);
    });

    if (this.config.logChat) {
      bot.on('messagestr', (msg) => {
        if (!live() || !session.spawned) return;
        const text = flattenChat(msg, 200);
        if (!text) return;
        const now = Date.now();
        if (now - session.chatWindowStart > 60_000) {
          session.chatWindowStart = now;
          session.chatCount = 0;
          session.chatThrottleLogged = false;
        }
        session.chatCount += 1;
        if (session.chatCount > CHAT_PER_MINUTE) {
          if (!session.chatThrottleLogged) {
            session.chatThrottleLogged = true;
            this.logger.warn('Server chat is very busy; hiding further chat lines for this minute.', src());
          }
          return;
        }
        this.logger.chat(text, src());
      });
    }
  }

  _onEnd(session, bot, attemptId, reason) {
    if (session.bot !== bot || session.attemptId !== attemptId) return; // stale or already handled
    this._clearTimers(session);
    session.bot = null;
    this._clearPending(session.accountId);
    if (session.manualStop || this.shuttingDown) return;

    if (session.onlineSince && Date.now() - session.onlineSince >= STABLE_MS) session.attemptNo = 0;
    const wasLoggedIn = session.loggedIn;
    const detail =
      session.lastKick || session.lastError || (reason ? flattenChat(String(reason), 200) : '') || 'The connection was closed.';
    session.onlineSince = null;
    session.username = wasLoggedIn ? session.username : null;

    if (session.autoReconnect && !session.fatal && session.attemptNo < this.config.reconnectMaxAttempts) {
      this._scheduleReconnect(session, detail);
      return;
    }

    let finalDetail = detail;
    if (session.autoReconnect && !session.fatal) {
      finalDetail = `${detail} (gave up after ${session.attemptNo} reconnect attempts)`;
    }
    this.logger[wasLoggedIn ? 'warn' : 'error'](`Disconnected: ${finalDetail}`, this._src(session));
    this._setStatus(session, wasLoggedIn ? 'disconnected' : 'error', finalDetail);
  }

  _scheduleReconnect(session, detail) {
    session.attemptNo += 1;
    const delay = Math.min(MAX_BACKOFF_MS, this.config.reconnectMinDelaySec * 1000 * 2 ** (session.attemptNo - 1));
    session.nextRetryAt = Date.now() + delay;
    this._setStatus(session, 'reconnecting', detail);
    this.logger.warn(
      `Disconnected: ${detail} Reconnecting in ${Math.round(delay / 1000)}s (attempt ${session.attemptNo}/${this.config.reconnectMaxAttempts}).`,
      this._src(session)
    );
    session.retryTimer = setTimeout(() => {
      session.retryTimer = null;
      session.nextRetryAt = null;
      if (session.manualStop || this.shuttingDown) return;
      this._startBot(session);
    }, delay);
    if (session.retryTimer.unref) session.retryTimer.unref();
  }

  _finish(session, status, error) {
    this._clearTimers(session);
    session.bot = null;
    this._setStatus(session, status, error);
  }

  // ------------------------------------------------------------- disconnect

  /** Stops an active connection, or dismisses one that has already ended. */
  disconnect(accountId) {
    const session = this.sessions.get(accountId);
    if (!session) throw new HttpError(404, 'No connection found for this account.');
    if (!this.isActive(session)) {
      this.sessions.delete(accountId);
      this.emit('removed', accountId);
      return { removed: true };
    }
    session.manualStop = true;
    session.attemptId += 1; // anything the old bot emits from now on is ignored
    this._clearTimers(session);
    this._clearPending(accountId);
    const bot = session.bot;
    session.bot = null;
    session.nextRetryAt = null;
    session.onlineSince = null;
    if (bot) safeEnd(bot);
    this.logger.info('Disconnected by you.', this._src(session));
    this._setStatus(session, 'disconnected', 'Disconnected by you.');
    return { removed: false };
  }

  /** Drop finished (non-active) connection entries matching a predicate. */
  dismissEnded(predicate) {
    for (const [id, session] of [...this.sessions]) {
      if (!this.isActive(session) && predicate(session)) {
        this.sessions.delete(id);
        this.emit('removed', id);
      }
    }
  }

  shutdown() {
    this.shuttingDown = true;
    for (const session of this.sessions.values()) {
      session.manualStop = true;
      session.attemptId += 1;
      this._clearTimers(session);
      if (session.bot) safeEnd(session.bot);
      session.bot = null;
    }
    for (const flow of this.signingIn.values()) flow.cancelled = true;
  }

  // ------------------------------------------------------ Microsoft sign-in

  /** Starts the official Microsoft device-code flow. Progress arrives through 'auth' events. */
  startSignIn(accountId) {
    const account = this.store.getAccount(accountId);
    if (!account) throw new HttpError(404, 'Account not found.');
    if (account.type !== 'microsoft') throw new HttpError(400, 'Only Microsoft accounts use sign-in.');
    if (this.isAccountBusy(accountId)) {
      throw new HttpError(409, 'This account is connected or already signing in. Disconnect it or cancel the sign-in first.');
    }
    const deps = this._load();
    const flow = { cancelled: false };
    this.signingIn.set(accountId, flow);
    const src = { source: account.name, accountId };
    this.logger.info('Starting Microsoft device-code sign-in...', src);

    (async () => {
      try {
        const authflow = new deps.Authflow(account.id, this.store.authDir(account.id), this._authOptions(deps), (data) => {
          if (flow.cancelled) return;
          this._setPending(accountId, 'signin', data);
          this.logger.info('Microsoft sign-in code issued. Open the sign-in box at the top of the dashboard.', src);
        });
        const result = await authflow.getMinecraftJavaToken({ fetchProfile: true });
        if (flow.cancelled) return;
        const name = result && result.profile && result.profile.name;
        if (!name) {
          throw new Error('This Microsoft account does not own Minecraft: Java Edition (no profile found).');
        }
        try {
          this.store.updateAccount(accountId, { profileName: name, authenticatedAt: Date.now() });
        } catch {
          /* account deleted meanwhile */
        }
        this.logger.success(`Signed in with Microsoft as ${name}.`, src);
        this._clearPending(accountId, { ok: true, message: `Signed in as ${name}.` });
        this.emit('accounts-changed');
      } catch (err) {
        if (flow.cancelled) return;
        const c = classifyError(err);
        this.logger.error(`Sign-in failed: ${c.message}`, src);
        this._clearPending(accountId, { ok: false, message: `Sign-in failed: ${c.message}` });
      } finally {
        if (this.signingIn.get(accountId) === flow) this.signingIn.delete(accountId);
      }
    })();

    return { started: true };
  }

  cancelSignIn(accountId) {
    const flow = this.signingIn.get(accountId);
    if (!flow) throw new HttpError(404, 'No sign-in is in progress for this account.');
    flow.cancelled = true;
    this.signingIn.delete(accountId);
    const account = this.store.getAccount(accountId);
    this.logger.info('Sign-in cancelled.', { source: account ? account.name : 'system', accountId });
    this._clearPending(accountId, { ok: false, message: 'Sign-in cancelled.' });
  }

  /** Forget the cached Microsoft tokens for one account. */
  signOut(accountId) {
    const account = this.store.getAccount(accountId);
    if (!account) throw new HttpError(404, 'Account not found.');
    if (account.type !== 'microsoft') throw new HttpError(400, 'Only Microsoft accounts can be signed out.');
    if (this.isAccountBusy(accountId)) {
      throw new HttpError(409, 'Disconnect this account (or cancel its sign-in) before signing out.');
    }
    this.store.clearAuthCache(accountId);
    this.store.updateAccount(accountId, { profileName: null, authenticatedAt: null });
    this.logger.info('Signed out. Cached Microsoft tokens were deleted.', { source: account.name, accountId });
  }
}

Object.assign(BotManager.prototype, require('./liveControl').methods);

module.exports = { BotManager, ACTIVE };
