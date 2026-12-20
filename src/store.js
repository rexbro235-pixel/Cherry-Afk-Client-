'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { HttpError, assertId } = require('./validators');

/**
 * Small JSON-file store for account and server profiles.
 *
 * What is stored: labels / offline usernames, server addresses, and timestamps.
 * What is NOT stored here: passwords (never collected) and tokens. Microsoft tokens live only in
 * the per-account auth cache folder written by prismarine-auth, inside DATA_DIR/auth/<accountId>.
 */
class Store {
  constructor(dataDir, { maxAccounts = 50, maxServers = 50 } = {}) {
    this.dataDir = dataDir;
    this.authRoot = path.join(dataDir, 'auth');
    this.file = path.join(dataDir, 'store.json');
    this.maxAccounts = maxAccounts;
    this.maxServers = maxServers;
    this.data = { version: 1, accounts: [], servers: [] };
    this.recoveredFrom = null;
  }

  init() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.authRoot, { recursive: true, mode: 0o700 });
    if (fs.existsSync(this.file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (!parsed || !Array.isArray(parsed.accounts) || !Array.isArray(parsed.servers)) {
          throw new Error('unexpected file shape');
        }
        this.data = { version: 1, accounts: parsed.accounts, servers: parsed.servers };
      } catch (err) {
        // Never throw away user data: move the unreadable file aside and start fresh.
        const backup = `${this.file}.corrupt-${Date.now()}`;
        fs.renameSync(this.file, backup);
        this.recoveredFrom = backup;
        this._save();
      }
    } else {
      this._save();
    }
    return this;
  }

  _save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  // ---------------------------------------------------------------- accounts

  listAccounts() {
    return this.data.accounts.map((a) => ({ ...a }));
  }

  getAccount(id) {
    const a = this.data.accounts.find((x) => x.id === id);
    return a ? { ...a } : null;
  }

  _accountNameTaken(type, name, exceptId) {
    const lower = name.toLowerCase();
    return this.data.accounts.some((a) => a.id !== exceptId && a.type === type && a.name.toLowerCase() === lower);
  }

  addAccount({ type, name, note, joinCommands }) {
    if (this.data.accounts.length >= this.maxAccounts) {
      throw new HttpError(409, `Account limit reached (${this.maxAccounts}). Delete an account first.`);
    }
    if (this._accountNameTaken(type, name)) {
      throw new HttpError(409, 'An account with that name already exists.');
    }
    const now = Date.now();
    const account = {
      id: crypto.randomUUID(),
      type,
      name,
      note: note || '',
      joinCommands: Array.isArray(joinCommands) ? joinCommands : [],
      profileName: null,
      authenticatedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.data.accounts.push(account);
    this._save();
    return { ...account };
  }

  updateAccount(id, patch) {
    const account = this.data.accounts.find((a) => a.id === id);
    if (!account) throw new HttpError(404, 'Account not found.');
    if (patch.name !== undefined && this._accountNameTaken(account.type, patch.name, id)) {
      throw new HttpError(409, 'An account with that name already exists.');
    }
    for (const key of ['name', 'note', 'joinCommands', 'profileName', 'authenticatedAt']) {
      if (patch[key] !== undefined) account[key] = patch[key];
    }
    account.updatedAt = Date.now();
    this._save();
    return { ...account };
  }

  deleteAccount(id) {
    const idx = this.data.accounts.findIndex((a) => a.id === id);
    if (idx === -1) throw new HttpError(404, 'Account not found.');
    this.data.accounts.splice(idx, 1);
    this._save();
    this.clearAuthCache(id);
  }

  // Auth cache folder for one account (created on demand, owner-only).
  authDir(accountId) {
    assertId(accountId);
    const dir = path.join(this.authRoot, accountId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  hasAuthCache(accountId) {
    try {
      assertId(accountId);
      const dir = path.join(this.authRoot, accountId);
      return fs.existsSync(dir) && fs.readdirSync(dir).length > 0;
    } catch {
      return false;
    }
  }

  clearAuthCache(accountId) {
    assertId(accountId);
    const dir = path.join(this.authRoot, accountId);
    // Defence in depth: only ever delete inside the auth root.
    if (path.dirname(dir) !== this.authRoot) return;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ----------------------------------------------------------------- servers

  listServers() {
    return this.data.servers.map((s) => ({ ...s }));
  }

  getServer(id) {
    const s = this.data.servers.find((x) => x.id === id);
    return s ? { ...s } : null;
  }

  _serverTaken(host, port, exceptId) {
    return this.data.servers.some((s) => s.id !== exceptId && s.host === host && s.port === port);
  }

  addServer({ name, host, port, version }) {
    if (this.data.servers.length >= this.maxServers) {
      throw new HttpError(409, `Server limit reached (${this.maxServers}). Delete a server first.`);
    }
    if (this._serverTaken(host, port)) throw new HttpError(409, 'A server with that address and port already exists.');
    const now = Date.now();
    const server = { id: crypto.randomUUID(), name, host, port, version: version || null, createdAt: now, updatedAt: now };
    this.data.servers.push(server);
    this._save();
    return { ...server };
  }

  updateServer(id, patch) {
    const server = this.data.servers.find((s) => s.id === id);
    if (!server) throw new HttpError(404, 'Server not found.');
    const host = patch.host !== undefined ? patch.host : server.host;
    const port = patch.port !== undefined ? patch.port : server.port;
    if (this._serverTaken(host, port, id)) throw new HttpError(409, 'A server with that address and port already exists.');
    for (const key of ['name', 'host', 'port', 'version']) {
      if (patch[key] !== undefined) server[key] = patch[key];
    }
    server.updatedAt = Date.now();
    this._save();
    return { ...server };
  }

  deleteServer(id) {
    const idx = this.data.servers.findIndex((s) => s.id === id);
    if (idx === -1) throw new HttpError(404, 'Server not found.');
    this.data.servers.splice(idx, 1);
    this._save();
  }
}

module.exports = { Store };
