'use strict';

const { checkHostAllowed, HttpError } = require('./validators');
const { flattenChat, classifyError } = require('./text');

const CACHE_MS = 30_000;
const PING_TIMEOUT_MS = 8_000;
const CONCURRENCY = 4;

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Real Minecraft "server list ping" status checks, cached briefly. Nothing here is simulated. */
class StatusChecker {
  constructor({ config, deps } = {}) {
    this.config = config;
    this.injected = deps || null;
    this._ping = null;
    this.cache = new Map(); // "host:port" -> { at, result }
    this.inflight = new Map();
  }

  _getPing() {
    if (this._ping) return this._ping;
    if (this.injected && this.injected.ping) {
      this._ping = this.injected.ping;
    } else {
      try {
        this._ping = require('minecraft-protocol').ping;
      } catch (err) {
        throw new HttpError(500, `Minecraft libraries are not installed: ${err.message}`);
      }
    }
    return this._ping;
  }

  async check(server, { force = false } = {}) {
    const key = `${server.host}:${server.port}`;
    const cached = this.cache.get(key);
    if (!force && cached && Date.now() - cached.at < CACHE_MS) return cached.result;
    if (this.inflight.has(key)) return this.inflight.get(key);

    const job = this._run(server)
      .then((result) => {
        this.cache.set(key, { at: Date.now(), result });
        return result;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, job);
    return job;
  }

  async _run(server) {
    const checkedAt = Date.now();
    try {
      await checkHostAllowed(server.host, server.port, this.config.allowPrivateHosts);
      const ping = this._getPing();
      const started = Date.now();
      const res = await withTimeout(
        new Promise((resolve, reject) => {
          const opts = { host: server.host, port: server.port };
          if (server.version) opts.version = server.version;
          ping(opts, (err, data) => (err ? reject(err) : resolve(data)));
        }),
        PING_TIMEOUT_MS,
        'Status ping timed out'
      );
      const latencyMs = typeof res.latency === 'number' ? res.latency : Date.now() - started;
      const version = res.version && typeof res.version === 'object' ? res.version.name : res.version;
      const players = res.players || {};
      return {
        online: true,
        latencyMs,
        version: version ? flattenChat(String(version), 40) : null,
        playersOnline: typeof players.online === 'number' ? players.online : res.playerCount ?? null,
        playersMax: typeof players.max === 'number' ? players.max : res.maxPlayers ?? null,
        motd: flattenChat(res.description !== undefined ? res.description : res.motd, 160),
        checkedAt,
        error: null,
      };
    } catch (err) {
      const message = err instanceof HttpError ? err.message : classifyError(err).message;
      return { online: false, latencyMs: null, version: null, playersOnline: null, playersMax: null, motd: '', checkedAt, error: message };
    }
  }

  async checkAll(servers, opts) {
    const results = {};
    let index = 0;
    const worker = async () => {
      while (index < servers.length) {
        const server = servers[index++];
        results[server.id] = await this.check(server, opts);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, servers.length) }, worker));
    return results;
  }
}

module.exports = { StatusChecker };
