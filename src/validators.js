'use strict';

const net = require('net');
const dns = require('dns').promises;

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MC_NAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const VERSION_RE = /^\d+\.\d+(\.\d+)?$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function assertId(id) {
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw new HttpError(400, 'Invalid id.');
  return id;
}

function str(value, field, { max = 200, required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new HttpError(400, `${field} is required.`);
    return '';
  }
  if (typeof value !== 'string') throw new HttpError(400, `${field} must be text.`);
  const v = value.trim();
  if (CONTROL_RE.test(v)) throw new HttpError(400, `${field} contains invalid characters.`);
  if (required && v.length === 0) throw new HttpError(400, `${field} is required.`);
  if (v.length > max) throw new HttpError(400, `${field} must be at most ${max} characters.`);
  return v;
}

function assertObject(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Request body must be a JSON object.');
  }
}

// ---------------------------------------------------------------- accounts

function parseAccountInput(body, existing = null) {
  assertObject(body);
  const type = existing ? existing.type : body.type;
  if (type !== 'offline' && type !== 'microsoft') {
    throw new HttpError(400, "Account type must be 'offline' or 'microsoft'.");
  }
  if (existing && body.type !== undefined && body.type !== existing.type) {
    throw new HttpError(400, 'Account type cannot be changed. Delete the account and add it again.');
  }
  const name = str(body.name, type === 'offline' ? 'Username' : 'Label', {
    required: true,
    max: type === 'offline' ? 16 : 32,
  });
  if (type === 'offline' && !MC_NAME_RE.test(name)) {
    throw new HttpError(400, 'Offline usernames must be 3-16 characters: letters, numbers and underscore only.');
  }
  const note = str(body.note, 'Note', { max: 100 });
  const out = { type, name, note };
  if (body.joinCommands !== undefined) out.joinCommands = parseJoinCommands(body.joinCommands);
  return out;
}

// Commands sent automatically after joining (for example /login <password>). Stored on the server only.
function parseJoinCommands(value) {
  if (!Array.isArray(value)) throw new HttpError(400, 'Join commands must be a list.');
  if (value.length > 3) throw new HttpError(400, 'You can save at most 3 join commands.');
  return value
    .map((v) => str(v, 'Join command', { max: 256 }))
    .filter((v) => v.length > 0);
}

// ----------------------------------------------------------------- servers

function isPrivateIPv4(ip) {
  const p = ip.split('.').map(Number);
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && p[2] === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateAddress(ip) {
  const v = net.isIP(ip);
  if (v === 4) return isPrivateIPv4(ip);
  if (v === 6) {
    const l = ip.toLowerCase();
    if (l === '::' || l === '::1') return true;
    const mapped = l.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIPv4(mapped[1]);
    if (l.startsWith('::ffff:')) return true;
    if (/^f[cd]/.test(l)) return true; // fc00::/7 unique local
    if (/^fe[89ab]/.test(l)) return true; // fe80::/10 link local
    if (l.startsWith('ff')) return true; // multicast
    return false;
  }
  return true; // not an IP at all: treat as unsafe
}

function normalizeHost(raw) {
  let host = raw.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa'];

function parseServerInput(body, { allowPrivate = false } = {}) {
  assertObject(body);
  const name = str(body.name, 'Server name', { required: true, max: 40 });
  let hostRaw = str(body.host, 'Server IP / host', { required: true, max: 253 });
  let portRaw = body.port;

  // Convenience: accept "host:port" in the host field.
  const colonCount = (hostRaw.match(/:/g) || []).length;
  if (colonCount === 1 && !hostRaw.startsWith('[')) {
    const [h, p] = hostRaw.split(':');
    hostRaw = h;
    if (portRaw === undefined || portRaw === null || portRaw === '') portRaw = p;
  }
  if (/[\s/\\@?#]/.test(hostRaw) || hostRaw.includes('://')) {
    throw new HttpError(400, 'Enter only the server address, for example play.example.com (no http://, paths or spaces).');
  }
  const host = normalizeHost(hostRaw);
  if (!net.isIP(host) && !HOST_RE.test(host)) {
    throw new HttpError(400, 'That does not look like a valid IP address or hostname.');
  }

  let port = 25565;
  if (portRaw !== undefined && portRaw !== null && portRaw !== '') {
    port = Number(portRaw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new HttpError(400, 'Port must be a whole number between 1 and 65535.');
    }
  }

  const version = str(body.version, 'Version', { max: 16 });
  if (version && !VERSION_RE.test(version)) {
    throw new HttpError(400, "Version must look like 1.20.4 (or leave it empty to auto-detect).");
  }

  if (!allowPrivate) {
    if (net.isIP(host) && isPrivateAddress(host)) throw privateHostError();
    if (host === 'localhost' || LOCAL_SUFFIXES.some((s) => host.endsWith(s))) throw privateHostError();
  }

  return { name, host, port, version: version || null };
}

function privateHostError() {
  return new HttpError(
    400,
    'That address points to a private or local network, which is blocked on this deployment.',
    'PRIVATE_HOST'
  );
}

/**
 * Resolve the host (and the SRV record Minecraft uses on the default port) and refuse
 * private/loopback targets. Best-effort protection: DNS can still change between this check
 * and the actual connection.
 */
async function checkHostAllowed(host, port, allowPrivate, resolver = dns) {
  if (allowPrivate) return;
  const bare = normalizeHost(host);
  if (net.isIP(bare)) {
    if (isPrivateAddress(bare)) throw privateHostError();
    return;
  }

  const assertPublic = async (name) => {
    if (net.isIP(name)) {
      if (isPrivateAddress(name)) throw privateHostError();
      return;
    }
    const records = await resolver.lookup(name, { all: true });
    if (!records || records.length === 0) throw new Error('no records');
    if (records.some((r) => isPrivateAddress(r.address))) throw privateHostError();
  };

  let lookupError = null;
  try {
    await assertPublic(bare);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    lookupError = err;
  }

  if (port === 25565) {
    let srv = [];
    try {
      srv = await resolver.resolveSrv(`_minecraft._tcp.${bare}`);
    } catch {
      srv = [];
    }
    for (const rec of srv) {
      try {
        await assertPublic(normalizeHost(rec.name));
      } catch (err) {
        if (err instanceof HttpError) throw err;
        // an unresolvable SRV target simply won't connect
      }
    }
    if (lookupError && srv.length > 0) return;
  }

  if (lookupError) {
    throw new HttpError(400, `Could not resolve "${host}". Check the address for typos.`, 'UNRESOLVED');
  }
}

// ------------------------------------------------------------- connections

function parseConnectInput(body) {
  assertObject(body);
  const accountId = assertId(body.accountId);
  const serverId = assertId(body.serverId);
  const autoReconnect = body.autoReconnect === true;
  return { accountId, serverId, autoReconnect };
}

module.exports = {
  HttpError,
  assertId,
  parseAccountInput,
  parseJoinCommands,
  parseServerInput,
  parseConnectInput,
  isPrivateAddress,
  checkHostAllowed,
};
