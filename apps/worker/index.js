// Процесс worker'а outbox: пул → адаптер доставки → цикл → graceful shutdown.
// События и их аренда живут в БД, поэтому SIGTERM не теряет очередь.
import { createPool, closePool } from '../../packages/core/src/db/pool.js';
import { createOutboxWorker } from '../../packages/core/src/services/outbox-worker.js';
import { recordWorkerHeartbeat } from '../../packages/core/src/services/heartbeat.js';
import { loadWorkerConfig } from './config.js';
import { createDelivery } from './delivery.js';

let config;
try {
  config = loadWorkerConfig();
} catch (error) {
  console.error(`Ошибка конфигурации worker: ${error.message}`);
  process.exit(1);
}

// Без MAX worker не должен забирать события: иначе они станут dead с
// постоянным кодом max_config вместо ожидания корректной конфигурации.
if (!config.maxConfigured) {
  console.error('Worker не запущен: задайте MAX_BOT_TOKEN и MAX_CHAT_ID в .env.');
  process.exit(1);
}

const pool = createPool({
  connectionString: config.databaseUrl,
  onError: (error) => console.error(`db.pool code=${error.code || error.name}`),
});

let deliver;
try {
  deliver = createDelivery({ config, pool, logger: console });
} catch (error) {
  console.error(`Worker не запущен: ${error.message}`);
  await closePool(pool);
  process.exit(1);
}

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
    // Heartbeat в БД читают /api/ready и worker health (US-23/T-03).
    // Сбой записи не останавливает доставку: только код в лог, без ПДн.
    recordWorkerHeartbeat(pool, { now: new Date(at) }).catch((error) => {
      console.error(`worker.heartbeat write code=${error?.code || error?.name || 'unknown'}`);
    });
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
    if (typeof deliver.close === 'function') deliver.close();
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
