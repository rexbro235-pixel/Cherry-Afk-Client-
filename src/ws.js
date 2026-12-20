'use strict';

const { WebSocketServer } = require('ws');

function originAllowed(req, config) {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser client; it still needs the session cookie
  if (config.allowedOrigins.includes(origin)) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/**
 * Real-time channel. Server -> browser messages:
 *   { type: 'log', entry }            a new console line
 *   { type: 'logs_cleared' }
 *   { type: 'connection', connection } a connection changed status
 *   { type: 'removed', accountId }     a finished connection was dismissed
 *   { type: 'auth', ... }              Microsoft device-code progress
 *   { type: 'data_changed' }           accounts/servers changed; refetch /api/state
 */
function attachWebSocket({ server, auth, config, logger, manager }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const clients = new Set();

  server.on('upgrade', (req, socket, head) => {
    const reject = (code, text) => {
      try {
        socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      } catch {
        /* socket already gone */
      }
      socket.destroy();
    };

    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      return reject(400, 'Bad Request');
    }
    if (pathname !== '/ws') return reject(404, 'Not Found');
    if (!originAllowed(req, config)) return reject(403, 'Forbidden');
    const session = auth.verifyRequest(req);
    if (!session) return reject(401, 'Unauthorized');
    if (clients.size >= config.maxWsClients) return reject(503, 'Service Unavailable');

    return wss.handleUpgrade(req, socket, head, (ws) => {
      ws.isAlive = true;
      ws.sessionExp = session.exp;
      clients.add(ws);
      ws.on('pong', () => {
        ws.isAlive = true;
      });
      ws.on('message', () => {}); // the browser never needs to send anything
      ws.on('close', () => clients.delete(ws));
      ws.on('error', () => clients.delete(ws));
      ws.send(JSON.stringify({ type: 'hello' }));
    });
  });

  function broadcast(message) {
    const data = JSON.stringify(message);
    for (const ws of clients) {
      if (ws.readyState === 1) {
        try {
          ws.send(data);
        } catch {
          /* closing */
        }
      }
    }
  }

  // Heartbeat: keeps idle proxies from dropping the socket and removes dead or expired clients.
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const ws of clients) {
      if (!ws.isAlive || ws.sessionExp < now) {
        ws.terminate();
        clients.delete(ws);
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {
        ws.terminate();
        clients.delete(ws);
      }
    }
  }, 30_000);
  if (heartbeat.unref) heartbeat.unref();

  logger.on('log', (entry) => broadcast({ type: 'log', entry }));
  logger.on('clear', () => broadcast({ type: 'logs_cleared' }));
  manager.on('connection', (connection) => broadcast({ type: 'connection', connection }));
  manager.on('removed', (accountId) => broadcast({ type: 'removed', accountId }));
  manager.on('chat', ({ accountId, entry }) => broadcast({ type: 'chat', accountId, entry }));
  manager.on('inventory', (accountId) => broadcast({ type: 'inventory', accountId }));
  manager.on('auth', (payload) => broadcast({ type: 'auth', ...payload }));
  manager.on('accounts-changed', () => broadcast({ type: 'data_changed' }));

  return {
    broadcast,
    clientCount: () => clients.size,
    close() {
      clearInterval(heartbeat);
      for (const ws of clients) ws.terminate();
      clients.clear();
      wss.close();
    },
  };
}

module.exports = { attachWebSocket };
