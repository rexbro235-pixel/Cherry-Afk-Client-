'use strict';

const crypto = require('crypto');
const { HttpError } = require('./validators');

const COOKIE_NAME = 'cherry_session';

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest();
}

function safeEqual(a, b) {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

/** Fixed-window in-memory rate limiter. */
class RateLimiter {
  constructor({ windowMs, max }) {
    this.windowMs = windowMs;
    this.max = max;
    this.hits = new Map();
    this.timer = setInterval(() => this._sweep(), Math.max(10_000, windowMs));
    if (this.timer.unref) this.timer.unref();
  }

  _sweep() {
    const now = Date.now();
    for (const [key, rec] of this.hits) if (rec.resetAt <= now) this.hits.delete(key);
  }

  hit(key) {
    const now = Date.now();
    let rec = this.hits.get(key);
    if (!rec || rec.resetAt <= now) {
      rec = { count: 0, resetAt: now + this.windowMs };
      this.hits.set(key, rec);
    }
    rec.count += 1;
    return { allowed: rec.count <= this.max, retryAfterSec: Math.max(1, Math.ceil((rec.resetAt - now) / 1000)) };
  }

  reset(key) {
    this.hits.delete(key);
  }
}

function createAuth(config) {
  const ttlMs = config.sessionHours * 3600 * 1000;
  const passwordDigest = sha256(config.adminPassword);

  function sign(payloadB64) {
    return crypto.createHmac('sha256', config.sessionSecret).update(payloadB64).digest('base64url');
  }

  function checkPassword(candidate) {
    if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 256) return false;
    return crypto.timingSafeEqual(sha256(candidate), passwordDigest);
  }

  function issueToken() {
    const payload = b64url(JSON.stringify({ exp: Date.now() + ttlMs, n: crypto.randomBytes(8).toString('hex') }));
    return `${payload}.${sign(payload)}`;
  }

  /** @returns {{exp:number}|null} */
  function verifyToken(token) {
    if (typeof token !== 'string') return null;
    const dot = token.indexOf('.');
    if (dot < 1) return null;
    const payload = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    if (!safeEqual(sig, sign(payload))) return null;
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (typeof data.exp !== 'number' || data.exp < Date.now()) return null;
      return { exp: data.exp };
    } catch {
      return null;
    }
  }

  function verifyRequest(req) {
    const cookies = parseCookies(req.headers && req.headers.cookie);
    return verifyToken(cookies[COOKIE_NAME]);
  }

  function isSecureRequest(req) {
    return Boolean(req.secure) || (req.headers && req.headers['x-forwarded-proto'] === 'https');
  }

  function sessionCookie(req, token) {
    const parts = [
      `${COOKIE_NAME}=${encodeURIComponent(token)}`,
      'HttpOnly',
      'Path=/',
      'SameSite=Strict',
      `Max-Age=${Math.floor(ttlMs / 1000)}`,
    ];
    if (isSecureRequest(req) || config.production) parts.push('Secure');
    return parts.join('; ');
  }

  function clearCookie(req) {
    const parts = [`${COOKIE_NAME}=`, 'HttpOnly', 'Path=/', 'SameSite=Strict', 'Max-Age=0'];
    if (isSecureRequest(req) || config.production) parts.push('Secure');
    return parts.join('; ');
  }

  function requireAuth(req, res, next) {
    const session = verifyRequest(req);
    if (!session) return next(new HttpError(401, 'Please sign in.', 'UNAUTHENTICATED'));
    req.session = session;
    return next();
  }

  return { checkPassword, issueToken, verifyToken, verifyRequest, sessionCookie, clearCookie, requireAuth };
}

module.exports = { createAuth, RateLimiter, parseCookies, COOKIE_NAME };
