// Bootstrap сервера: конфиг → пул БД → MAX-клиент для health → handler → HTTP.
// SIGUSR2 — drain; SIGTERM/SIGINT — graceful shutdown.
import http from 'node:http';
import { loadConfig } from './config.js';
import { createMaxClient } from '../../packages/max/src/client.js';
import { closePool, createPool } from '../../packages/core/src/db/pool.js';
import { createRequest } from '../../packages/core/src/services/requests.js';
import { createHandler } from './app.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`Ошибка конфигурации: ${err.message}`);
  process.exit(1);
}

// Пул ленивый: недоступная БД не роняет процесс, а даёт 503 на заявке.
let pool;
let saveRequest;
if (config.databaseUrl) {
  pool = createPool({
    connectionString: config.databaseUrl,
    onError: (error) => console.error(`db.pool code=${error.code || error.name}`),
  });
  saveRequest = (input, options) => createRequest(input, { pool, ...options });
}

const maxClient = createMaxClient(config);
const handler = createHandler({ config, maxClient, createRequest: saveRequest });
const server = http.createServer(handler);

server.listen(config.port, config.host, () => {
  console.log(
    `UYUT listening on http://${config.host}:${config.port}, ` +
      `DB configured: ${config.databaseUrl ? 'yes' : 'no'}, ` +
      `MAX configured: ${config.maxConfigured ? 'yes' : 'no'}`,
  );
});

// Blue-green: новые заявки получают 503, статика продолжает работать,
// очередь MAX отклоняется. Переключение upstream — после drain.
process.on('SIGUSR2', () => {
  console.log('SIGUSR2: drain — новые заявки отклоняются, статика работает.');
  handler.drain(true);
  maxClient.close();
});

function shutdown(signal) {
  console.log(`${signal}: останавливаю сервер.`);
  handler.drain(true);
  server.close(async () => {
    if (pool) {
      try {
        await closePool(pool);
      } catch (error) {
        console.error(`db.close code=${error?.code || error?.name || 'unknown'}`);
      }
    }
    process.exit(0);
  });
  server.closeIdleConnections();
  // Очередь отклоняется; активный fetch не отменяем — даём завершиться/таймауту.
  maxClient.close();
  setTimeout(() => process.exit(1), config.maxRequestTimeoutMs + 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (err) => {
  console.error(`unhandledRejection: ${err?.name || 'unknown'}`);
});