// Bootstrap сервера: конфиг → пул БД → MAX-клиент для health → handler → HTTP.
// SIGUSR2 — drain; SIGTERM/SIGINT — graceful shutdown.
import http from 'node:http';
import { loadConfig } from './config.js';
import { createMaxClient } from '../../packages/max/src/client.js';
import { closePool, createPool } from '../../packages/core/src/db/pool.js';
import { readMigrations } from '../../packages/core/src/db/migrate.js';
import { createRequest } from '../../packages/core/src/services/requests.js';
import { getReadiness, createCachedReadiness } from '../../packages/core/src/services/readiness.js';
import { collectMetrics } from '../../packages/core/src/services/metrics.js';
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
let readiness;
if (config.databaseUrl) {
  pool = createPool({
    connectionString: config.databaseUrl,
    onError: (error) => console.error(`db.pool code=${error.code || error.name}`),
  });
  saveRequest = (input, options) => createRequest(input, { pool, ...options });

  // Readiness сравнивает схему БД с миграциями образа. Каталог миграций —
  // часть образа; если он недоступен, сравнение пропускается (не блокер).
  let expectedMigrationVersion = null;
  try {
    const migrations = await readMigrations();
    if (migrations.length > 0) {
      expectedMigrationVersion = Math.max(...migrations.map((m) => Number(m.version)));
    }
  } catch {
    expectedMigrationVersion = null;
  }
  // Публичный /api/ready кэшируется на 5 с: флуд GET не бьёт в БД чаще.
  readiness = createCachedReadiness(() =>
    getReadiness(pool, {
      heartbeatMaxAgeMs: config.readyHeartbeatMaxAgeMs,
      outboxMaxPending: config.readyOutboxMaxPending,
      outboxMaxLagSec: config.readyOutboxMaxLagSec,
      expectedMigrationVersion,
    }),
  );
}

const maxClient = createMaxClient(config);

// Метрики (US-23/T-04): кэш как у /api/ready — частый scrape не бьёт в БД
// чаще ttl. Счётчики handler.stats читаются лениво, в момент сбора.
let handler;
const metrics = config.metricsToken
  ? createCachedReadiness(
      () =>
        collectMetrics(pool, {
          diskPath: config.metricsDiskPath,
          backupDir: config.metricsBackupDir || null,
          appStats: () => ({
            ...handler.stats,
            maxQueueDepth: maxClient.queueDepth(),
          }),
        }),
      { ttlMs: config.metricsTtlMs },
    )
  : undefined;

handler = createHandler({ config, maxClient, createRequest: saveRequest, readiness, metrics });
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