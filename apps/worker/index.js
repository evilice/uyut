// Процесс worker'а outbox: пул → адаптер доставки → цикл → graceful shutdown.
// События и их аренда живут в БД, поэтому SIGTERM не теряет очередь.
import { createPool, closePool } from '../../packages/core/src/db/pool.js';
import { createOutboxWorker } from '../../packages/core/src/services/outbox-worker.js';
import { loadWorkerConfig } from './config.js';
import { createDelivery } from './delivery.js';

let config;
try {
  config = loadWorkerConfig();
} catch (error) {
  console.error(`Ошибка конфигурации worker: ${error.message}`);
  process.exit(1);
}

let deliver;
try {
  deliver = createDelivery({ config, logger: console });
} catch (error) {
  console.error(`Worker не запущен: ${error.message}`);
  process.exit(1);
}

const pool = createPool({
  connectionString: config.databaseUrl,
  onError: (error) => console.error(`db.pool code=${error.code || error.name}`),
});

const worker = createOutboxWorker({
  pool,
  deliver,
  ...config.outbox,
  logger: console,
  onHeartbeat: ({ at, lastSummary, totals }) => {
    const summary = lastSummary ?? { claimed: 0, sent: 0, failed: 0, dead: 0 };
    console.log(
      `worker.heartbeat at=${at} claimed=${summary.claimed} sent=${summary.sent} ` +
        `failed=${summary.failed} dead=${summary.dead} total_sent=${totals.sent}`,
    );
  },
});

worker.start();

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: worker останавливается после текущей пачки.`);
  // Страховка от зависшего deliver: не держим контейнер до внешнего таймаута.
  const force = setTimeout(() => process.exit(1), 30_000);
  force.unref();
  try {
    // Аренда не снимается принудительно: если процесс не успел, событие
    // вернётся после OUTBOX_LEASE_MS.
    await worker.stop();
    await closePool(pool);
  } catch (error) {
    console.error(`worker shutdown code=${error?.name || 'unknown'}`);
    process.exit(1);
  } finally {
    clearTimeout(force);
  }
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

process.on('unhandledRejection', (error) => {
  console.error(`unhandledRejection: ${error?.name || 'unknown'}`);
});
