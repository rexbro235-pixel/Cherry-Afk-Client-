'use strict';

// Live control for an online connection: chat, inventory, movement, map and details.
// These functions are mixed into BotManager (so `this` is the manager).
// Everything here acts on a bot that is really online; nothing is simulated.

const { HttpError } = require('./validators');
const { flattenChat } = require('./text');

const CHAT_MAX = 300;
const MIN_SEND_GAP_MS = 400;
const MAP_MIN_INTERVAL_MS = 700;
// Commands that carry a password: shown as "/login ****" everywhere (console, chat panel, logs).
const SECRET_CMD = /^\/(login|l|log|register|reg|changepassword|changepass|cp|password|passwd|unregister|2fa|totp)(\s|$)/i;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const DIRS = ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint'];
const AIRS = new Set(['air', 'cave_air', 'void_air']);

function redactSecret(text) {
  const m = SECRET_CMD.exec(text);
  return m ? `/${m[1]} ****` : text;
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round1 = (v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : null);

const COLORS = [
  [/water|kelp|seagrass/, '#3b6fd8'], [/lava|magma/, '#e25822'], [/ice/, '#9ec9f0'], [/snow/, '#f2f6f8'],
  [/leaves|azalea/, '#2f6b2a'], [/grass|moss|fern|clover/, '#5d9b3a'], [/sandstone/, '#c9b57a'], [/sand/, '#dbd09a'],
  [/log|wood|planks|stem|hyphae|bamboo/, '#8b6b3e'], [/mud|dirt|podzol|farmland|path|rooted/, '#7a5530'],
  [/gravel|clay/, '#8a8380'], [/obsidian/, '#1b1426'], [/bedrock/, '#303030'], [/end_stone/, '#d8d7a0'],
  [/netherrack|nether|crimson|warped|soul|basalt|blackstone/, '#7a2a2a'], [/glass/, '#bcd8e6'],
  [/deepslate|stone|cobble|andesite|diorite|granite|tuff|calcite|ore|brick/, '#7d7d82'],
  [/red/, '#b8322e'], [/orange/, '#d9822b'], [/yellow|gold|hay/, '#e0c43a'], [/lime/, '#7fc02d'], [/green/, '#4a6b2a'],
  [/cyan/, '#2a8a96'], [/light_blue/, '#5aa6dc'], [/blue|lapis/, '#2e4fa3'], [/purple|magenta|amethyst/, '#8a3fb0'],
  [/pink/, '#e58ab0'], [/brown/, '#6b4a2e'], [/black/, '#1c1c20'], [/light_gray/, '#9a9a9a'], [/gray/, '#4a4a50'],
  [/white|quartz|iron/, '#e4e4e4'],
];

function colorFor(name) {
  for (const [re, hex] of COLORS) if (re.test(name)) return hex;
  return '#66666e';
}

function equipDestination(name) {
  if (/_helmet$|^turtle_helmet$|_head$|_skull$|carved_pumpkin/.test(name)) return 'head';
  if (/_chestplate$|^elytra$/.test(name)) return 'torso';
  if (/_leggings$/.test(name)) return 'legs';
  if (/_boots$/.test(name)) return 'feet';
  if (name === 'shield') return 'off-hand';
  return 'hand';
}

const methods = {
  _requireOnline(accountId) {
    const s = this.sessions.get(accountId);
    if (!s) throw new HttpError(404, 'No connection found for this account.');
    if (s.status !== 'online' || !s.bot) throw new HttpError(409, 'This account is not online yet.');
    return s;
  },

  // ------------------------------------------------------------------ chat
  _pushChat(session, text, kind) {
    const entry = { id: ++session.chatSeq, ts: Date.now(), kind, text };
    session.chat.push(entry);
    if (session.chat.length > CHAT_MAX) session.chat.splice(0, session.chat.length - CHAT_MAX);
    this.emit('chat', { accountId: session.accountId, entry });
    return entry;
  },

  _recordChat(session, msg, position) {
    if (position === 'game_info') return; // action bar text is not chat
    const text = flattenChat(msg, 300);
    if (text) this._pushChat(session, text, 'chat');
  },

  getChat(accountId) {
    const s = this.sessions.get(accountId);
    if (!s) throw new HttpError(404, 'No connection found for this account.');
    return s.chat.slice();
  },

  sendChat(accountId, text) {
    const s = this._requireOnline(accountId);
    if (typeof text !== 'string') throw new HttpError(400, 'Message must be text.');
    const msg = text.trim();
    if (!msg) throw new HttpError(400, 'Type a message or command first.');
    if (msg.length > 256) throw new HttpError(400, 'Minecraft limits messages to 256 characters.');
    if (CONTROL_RE.test(msg)) throw new HttpError(400, 'The message contains invalid characters.');
    const now = Date.now();
    if (now - s.lastSentAt < MIN_SEND_GAP_MS) throw new HttpError(429, 'Slow down: wait a moment between messages.');
    s.lastSentAt = now;
    try {
      s.bot.chat(msg);
    } catch (err) {
      throw new HttpError(500, `Could not send: ${err.message}`);
    }
    const shown = redactSecret(msg);
    this._pushChat(s, `> ${shown}`, 'self');
    this.logger.info(`> ${shown}`, this._src(s));
    return { ok: true };
  },

  // After spawning: run the account's saved join commands (for example /login), then watch the inventory.
  _onOnline(session, bot) {
    const account = this.store.getAccount(session.accountId);
    const cmds = account && Array.isArray(account.joinCommands) ? account.joinCommands : [];
    const delay = this.config.joinCommandDelayMs ?? 2000;
    const gap = this.config.joinCommandGapMs ?? 1500;
    cmds.forEach((cmd, i) => {
      const timer = setTimeout(() => {
        if (session.bot !== bot || session.status !== 'online') return;
        try {
          bot.chat(cmd);
        } catch (err) {
          this.logger.error(`Join command ${i + 1} failed: ${err.message}`, this._src(session));
          return;
        }
        const shown = redactSecret(cmd);
        this._pushChat(session, `> ${shown}`, 'self');
        this.logger.info(`Ran saved join command ${i + 1}/${cmds.length}: ${shown}`, this._src(session));
      }, delay + i * gap);
      if (timer.unref) timer.unref();
      session.joinTimers.push(timer);
    });

    if (bot.inventory && typeof bot.inventory.on === 'function') {
      let pending = null;
      bot.inventory.on('updateSlot', () => {
        if (pending) return;
        pending = setTimeout(() => {
          pending = null;
          this.emit('inventory', session.accountId);
        }, 250);
        if (pending.unref) pending.unref();
      });
    }
  },

  _clearJoinTimers(session) {
    for (const t of session.joinTimers || []) clearTimeout(t);
    session.joinTimers = [];
    for (const t of Object.values(session.ctlTimers || {})) clearTimeout(t);
    session.ctlTimers = {};
  },

  // --------------------------------------------------------------- details
  getDetails(accountId) {
    const s = this.sessions.get(accountId);
    if (!s) throw new HttpError(404, 'No connection found for this account.');
    if (s.status !== 'online' || !s.bot) return { online: false, status: s.status };
    const bot = s.bot;
    const p = bot.entity && bot.entity.position;
    const table = bot.players || {};
    const players = Object.values(table)
      .filter((x) => x && x.username)
      .map((x) => ({ name: x.username, ping: num(x.ping) }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 300);
    const held = bot.heldItem ? { name: bot.heldItem.displayName || bot.heldItem.name, count: bot.heldItem.count } : null;
    return {
      online: true,
      vitals: {
        health: num(bot.health),
        food: num(bot.food),
        x: p ? round1(p.x) : null,
        y: p ? round1(p.y) : null,
        z: p ? round1(p.z) : null,
        yaw: bot.entity ? num(bot.entity.yaw) : null,
        dimension: bot.game && bot.game.dimension ? String(bot.game.dimension).replace(/^minecraft:/, '') : null,
        gameMode: bot.game && bot.game.gameMode ? String(bot.game.gameMode) : null,
      },
      players,
      playerCount: Object.keys(table).length,
      held,
      version: bot.version || null,
    };
  },

  // ------------------------------------------------------------- inventory
  getInventory(accountId) {
    const s = this._requireOnline(accountId);
    const bot = s.bot;
    const slots = (bot.inventory && bot.inventory.slots) || [];
    const item = (i) => {
      const it = slots[i];
      return it ? { slot: i, name: it.name, displayName: it.displayName || it.name, count: it.count } : null;
    };
    const range = (from, to) => Array.from({ length: to - from + 1 }, (_, k) => item(from + k));
    return {
      armor: { head: item(5), chest: item(6), legs: item(7), feet: item(8) },
      offhand: item(45),
      main: range(9, 35),
      hotbar: range(36, 44),
      selected: typeof bot.quickBarSlot === 'number' ? bot.quickBarSlot : 0,
    };
  },

  async inventoryAction(accountId, body) {
    const s = this._requireOnline(accountId);
    const bot = s.bot;
    const b = body && typeof body === 'object' ? body : {};
    const slot = Number(b.slot);
    if (!Number.isInteger(slot) || slot < 0 || slot > 45) throw new HttpError(400, 'Invalid inventory slot.');
    const item = bot.inventory.slots[slot];
    if (!item) throw new HttpError(400, 'That slot is empty.');
    try {
      switch (b.action) {
        case 'select':
          if (slot < 36 || slot > 44) throw new HttpError(400, 'Only hotbar items can be selected.');
          bot.setQuickBarSlot(slot - 36);
          break;
        case 'use':
          if (slot >= 36 && slot <= 44) bot.setQuickBarSlot(slot - 36);
          await bot.activateItem();
          break;
        case 'equip':
          await bot.equip(item, equipDestination(item.name));
          break;
        case 'drop':
          if (b.all === true) await bot.tossStack(item);
          else await bot.toss(item.type, item.metadata == null ? null : item.metadata, 1);
          break;
        default:
          throw new HttpError(400, 'Unknown inventory action.');
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, `Action failed: ${err.message}`);
    }
    return this.getInventory(accountId);
  },

  // -------------------------------------------------------------- movement
  move(accountId, body) {
    const s = this._requireOnline(accountId);
    const b = body && typeof body === 'object' ? body : {};
    if (!DIRS.includes(b.dir)) throw new HttpError(400, 'Unknown movement.');
    const ms = clamp(Number(b.ms) || 400, 100, 2000);
    s.bot.setControlState(b.dir, true);
    clearTimeout(s.ctlTimers[b.dir]);
    // Always released automatically, so a lost connection can never leave the bot running.
    s.ctlTimers[b.dir] = setTimeout(() => {
      try {
        s.bot && s.bot.setControlState(b.dir, false);
      } catch {
        /* bot already closed */
      }
    }, ms);
    if (s.ctlTimers[b.dir].unref) s.ctlTimers[b.dir].unref();
    return { ok: true };
  },

  look(accountId, body) {
    const s = this._requireOnline(accountId);
    const d = body && body.dir;
    const steps = { left: [Math.PI / 4, 0], right: [-Math.PI / 4, 0], up: [0, Math.PI / 6], down: [0, -Math.PI / 6] };
    if (!steps[d]) throw new HttpError(400, 'Unknown look direction.');
    const e = s.bot.entity || { yaw: 0, pitch: 0 };
    const pitch = clamp((e.pitch || 0) + steps[d][1], -Math.PI / 2 + 0.01, Math.PI / 2 - 0.01);
    Promise.resolve(s.bot.look((e.yaw || 0) + steps[d][0], pitch, true)).catch(() => {});
    return { ok: true };
  },

  // ------------------------------------------------------------------- map
  getMap(accountId, radius) {
    const s = this._requireOnline(accountId);
    const bot = s.bot;
    const r = clamp(Number.parseInt(radius, 10) || 16, 6, 24);
    if (s.mapCache && s.mapCache.r === r && Date.now() - s.mapCache.at < MAP_MIN_INTERVAL_MS) return s.mapCache.data;
    if (!bot.entity || !bot.entity.position) throw new HttpError(409, 'The world is still loading.');

    const here = bot.entity.position;
    const base = here.floored();
    const palette = [];
    const index = new Map();
    const rows = [];
    for (let dz = -r; dz <= r; dz += 1) {
      let row = '';
      for (let dx = -r; dx <= r; dx += 1) {
        let ch = '.'; // '.' = not loaded / nothing found
        for (let dy = 6; dy >= -24; dy -= 1) {
          const block = bot.blockAt(base.offset(dx, dy, dz));
          if (block && !AIRS.has(block.name)) {
            const hex = colorFor(block.name);
            let i = index.get(hex);
            if (i === undefined) {
              i = palette.length < 60 ? palette.length : 0;
              if (palette.length < 60) {
                palette.push(hex);
                index.set(hex, i);
              }
            }
            ch = String.fromCharCode(48 + i);
            break;
          }
        }
        row += ch;
      }
      rows.push(row);
    }
    const nearby = [];
    for (const e of Object.values(bot.entities || {})) {
      if (!e || e === bot.entity || e.type !== 'player' || !e.username || !e.position) continue;
      const dx = e.position.x - here.x;
      const dz = e.position.z - here.z;
      if (Math.abs(dx) <= r + 1 && Math.abs(dz) <= r + 1) nearby.push({ name: e.username, dx: round1(dx), dz: round1(dz) });
      if (nearby.length >= 60) break;
    }
    const data = {
      radius: r,
      rows,
      palette,
      nearby,
      self: { x: round1(here.x), y: round1(here.y), z: round1(here.z), yaw: bot.entity.yaw || 0 },
    };
    s.mapCache = { r, at: Date.now(), data };
    return data;
  },
};

module.exports = { methods, redactSecret, colorFor, equipDestination };
