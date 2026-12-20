'use strict';

const EventEmitter = require('events');

// Defence in depth: nothing we log should ever contain a token, but strip anything that looks like one.
const REDACTIONS = [
  [/eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g, '[token]'],
  [/(bearer\s+)[\w.\-~+/]+=*/gi, '$1[token]'],
  [/(access_token|refresh_token|id_token|password|secret)(["'\s:=]+)[^\s"',}]+/gi, '$1$2[redacted]'],
];

function redact(text) {
  let out = String(text);
  for (const [re, rep] of REDACTIONS) out = out.replace(re, rep);
  return out;
}

class Logger extends EventEmitter {
  constructor(max = 1000, { echo = true } = {}) {
    super();
    this.max = max;
    this.echo = echo;
    this.entries = [];
    this.seq = 0;
  }

  add(level, message, meta = {}) {
    const entry = {
      id: ++this.seq,
      ts: Date.now(),
      level,
      source: meta.source || 'system',
      accountId: meta.accountId || null,
      message: redact(message).slice(0, 500),
    };
    this.entries.push(entry);
    if (this.entries.length > this.max) this.entries.splice(0, this.entries.length - this.max);
    if (this.echo) {
      // Mirror to stdout so the hosting provider's log viewer shows the same thing.
      console.log(`[${new Date(entry.ts).toISOString()}] [${level}] ${entry.source}: ${entry.message}`);
    }
    this.emit('log', entry);
    return entry;
  }

  info(message, meta) { return this.add('info', message, meta); }
  success(message, meta) { return this.add('success', message, meta); }
  warn(message, meta) { return this.add('warn', message, meta); }
  error(message, meta) { return this.add('error', message, meta); }
  chat(message, meta) { return this.add('chat', message, meta); }

  list(limit = 500) {
    const n = Math.max(1, Math.min(limit, this.max));
    return this.entries.slice(-n);
  }

  clear() {
    this.entries = [];
    this.emit('clear');
  }
}

module.exports = { Logger, redact };
