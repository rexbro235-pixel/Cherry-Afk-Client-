'use strict';

const http = require('http');
const { loadConfig } = require('./src/config');
const { Logger } = require('./src/logger');
const { Store } = require('./src/store');
const { BotManager } = require('./src/botManager');
const { StatusChecker } = require('./src/statusChecker');
const { createAuth } = require('./src/auth');
const { createApp } = require('./src/app');
const { attachWebSocket } = require('./src/ws');

function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error(`\nConfiguration error: ${err.message}\n`);
    process.exit(1);
  }

  const logger = new Logger(config.logBuffer);
  const store = new Store(config.dataDir, config).init();
  const manager = new BotManager({ store, logger, config });
  const statusChecker = new StatusChecker({ config });
  const auth = createAuth(config);

  let ws = null;
  const app = createApp({
    config,
    store,
    logger,
    manager,
    statusChecker,
    auth,
    notifyDataChanged: () => ws && ws.broadcast({ type: 'data_changed' }),
  });

  const server = http.createServer(app);
  ws = attachWebSocket({ server, auth, config, logger, manager });

  server.listen(config.port, config.host, () => {
    logger.info(`Cherry AFK Client listening on http://${config.host}:${config.port}`);
    logger.info(
      `Data directory: ${config.dataDir} | max accounts ${config.maxAccounts} | max simultaneous connections ${config.maxConnections}`
    );
    if (store.recoveredFrom) {
      logger.warn(`The saved data file could not be read. It was moved to ${store.recoveredFrom} and a fresh one was created.`);
    }
    if (config.generatedPassword) {
      // Development convenience only; production refuses to start without ADMIN_PASSWORD.
      console.log(`\n  No ADMIN_PASSWORD set. Temporary dashboard password for this run: ${config.adminPassword}\n`);
    }
    if (config.allowPrivateHosts) {
      logger.warn('ALLOW_PRIVATE_HOSTS is on: connections to private/local addresses are permitted.');
    }
  });

  // Keep AFK sessions alive if a library throws in a callback, but restart if things go badly wrong.
  const crashes = [];
  const onFatal = (label) => (err) => {
    const msg = err && err.stack ? err.stack : String(err);
    logger.error(`${label}: ${msg.split('\n').slice(0, 3).join(' | ')}`);
    const now = Date.now();
    crashes.push(now);
    while (crashes.length && now - crashes[0] > 60_000) crashes.shift();
    if (crashes.length > 10) {
      console.error('Too many unexpected errors in one minute. Exiting so the host can restart the app.');
      process.exit(1);
    }
  };
  process.on('uncaughtException', onFatal('Uncaught exception'));
  process.on('unhandledRejection', onFatal('Unhandled rejection'));

  let closing = false;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    console.log(`\n${signal} received, disconnecting bots and shutting down...`);
    manager.shutdown();
    ws.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
