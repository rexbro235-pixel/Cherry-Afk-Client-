'use strict';

// Helpers that turn Minecraft chat components and library errors into short plain text.

function simplifyNbt(v) {
  if (v && typeof v === 'object' && 'type' in v && 'value' in v) {
    if (v.type === 'compound' && v.value && typeof v.value === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v.value)) out[k] = simplifyNbt(val);
      return out;
    }
    if (v.type === 'list' && v.value && Array.isArray(v.value.value)) {
      return v.value.value.map(simplifyNbt);
    }
    return v.value;
  }
  return v;
}

function stripFormatting(s) {
  return s.replace(/§[0-9a-fk-or]/gi, '');
}

function flattenInner(value, depth) {
  if (value === null || value === undefined || depth > 8) return '';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return flattenInner(JSON.parse(trimmed), depth + 1);
      } catch {
        /* plain text that happens to start with a bracket */
      }
    }
    return stripFormatting(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map((v) => flattenInner(v, depth + 1)).join('');
  if (typeof value === 'object') {
    const v = simplifyNbt(value);
    if (v !== value) return flattenInner(v, depth + 1);
    let out = '';
    if (typeof v.text === 'string') out += stripFormatting(v.text);
    else if (typeof v.translate === 'string') out += v.translate;
    if (v.extra) out += flattenInner(v.extra, depth + 1);
    return out;
  }
  return '';
}

function flattenChat(value, maxLen = 300) {
  let text = '';
  try {
    text = flattenInner(value, 0);
  } catch {
    text = '';
  }
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

/**
 * Turn a library error into { message, fatal }.
 * "fatal" means retrying automatically would not help (bad auth, unsupported version, ban...).
 */
function classifyError(err) {
  const raw = String((err && (err.message || err)) || 'Unknown error').replace(/\s+/g, ' ').slice(0, 300);
  const code = err && err.code;

  if (code === 'ECONNREFUSED') {
    return { message: 'Connection refused. The server is offline, or the IP/port is wrong.', fatal: false };
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return { message: 'The server address could not be resolved (DNS lookup failed).', fatal: false };
  }
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || /timed out|timeout/i.test(raw)) {
    return { message: `The connection timed out. (${raw})`, fatal: false };
  }
  if (code === 'ECONNRESET') {
    return { message: 'The connection was reset by the server.', fatal: false };
  }
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return { message: 'The server could not be reached (network unreachable).', fatal: false };
  }
  if (/unsupported protocol|unsupported.*version|version .* is not supported|not supported/i.test(raw)) {
    return {
      message: `This Minecraft version is not supported by the installed Mineflayer. Set a version on the server profile or update mineflayer. (${raw})`,
      fatal: true,
    };
  }
  if (/failed to verify username|invalid session|authentication servers are down|not authenticated with minecraft/i.test(raw)) {
    return {
      message: `The server rejected the login (online-mode check). Use a signed-in Microsoft account for online-mode servers. (${raw})`,
      fatal: true,
    };
  }
  if (/does not own|game_not_owned|no .*minecraft.*(profile|licen)|entitlement/i.test(raw)) {
    return { message: `This Microsoft account does not appear to own Minecraft: Java Edition. (${raw})`, fatal: true };
  }
  if (/xsts|xbox|msa|microsoft|oauth|device code|authorization_|invalid_grant|expired/i.test(raw)) {
    return { message: `Microsoft authentication failed: ${raw}`, fatal: true };
  }
  return { message: raw, fatal: false };
}

function isBanMessage(text) {
  return /\bban(ned)?\b|blacklist|not whitelisted|whitelist/i.test(text || '');
}

// Servers that kick idle players are enforcing their AFK rules; we respect that and do not retry.
function isAfkKick(text) {
  return /\bafk\b|\bidle\b|inactiv|away from keyboard/i.test(text || '');
}

module.exports = { flattenChat, classifyError, isBanMessage, isAfkKick };
