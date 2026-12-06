// CLI worker'а: состояние очереди, ручной повтор dead-letter, retention и health.
//
//   node apps/worker/cli.js stats
//   node apps/worker/cli.js retry <event-id> --actor <admin-id> --role admin|owner
//   node apps/worker/cli.js retention [--apply] [--batch-size N] [--types a,b]
//   node apps/worker/cli.js health
//
// HTTP/UI появится в US-13; здесь только сервис и понятный операторский вход.
// Секреты и ПДн не печатаются: статусы, типы событий и технические коды.
import { closePool, createPool } from '../../packages/core/src/db/pool.js';
import {
  getOutboxQueueStats,
  retryDeadOutboxEvent,
} from '../../packages/core/src/services/outbox.js';
import { getReadiness } from '../../packages/core/src/services/readiness.js';
import { runRetention } from '../../packages/core/src/services/retention.js';
import { loadWorkerConfig } from './config.js';

function readFlag(args, name) {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return null;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`Флаг --${name} требует значения.`);
  }
  return value;
}

async function main(argv) {
  const [command, ...args] = argv;
  if (
    command !== 'stats' &&
    command !== 'retry' &&
    command !== 'retention' &&
    command !== 'health'
  ) {
    throw new Error(
      'Команда: stats | retry <event-id> --actor <id> --role admin|owner | ' +
        'retention [--apply] [--batch-size N] [--types a,b] | health.',
    );
  }

  // stats/retry работают по БД и не требуют валидных MAX-переменных.
  const config = loadWorkerConfig(process.env, { includeMax: false });
  const pool = createPool({
    connectionString: config.databaseUrl,
    onError: (error) => console.error(`db.pool code=${error.code || error.name}`),
  });

  try {
    if (command === 'stats') {
      const stats = await getOutboxQueueStats(pool, {
        maxAttempts: config.outbox.maxAttempts,
      });
      console.log(JSON.stringify(stats, null, 2));
      return;
    }

    if (command === 'health') {
      // Health worker'а для docker healthcheck и оператора: только БД и
      // свежесть собственного heartbeat (миграции и очередь — не отказ
      // worker'а). failing → код 1; degraded — процесс жив.
      // OUTBOX_HEARTBEAT_MS=0 отключает и запись, и проверку свежести.
      const result = await getReadiness(pool, {
        workerOnly: true,
        heartbeatMaxAgeMs:
          config.outbox.heartbeatIntervalMs === 0 ? 0 : config.outbox.heartbeatIntervalMs * 3,
      });
      console.log(JSON.stringify(result, null, 2));
      if (result.status === 'failing') process.exitCode = 1;
      return;
    }

    if (command === 'retention') {
      const rawBatch = readFlag(args, 'batch-size');
      const rawTypes = readFlag(args, 'types');
      const parsedTypes = rawTypes === null
        ? null
        : rawTypes.split(',').map((type) => type.trim()).filter(Boolean);
      if (rawTypes !== null && parsedTypes.length === 0) {
        throw new Error('--types: укажите хотя бы один тип данных.');
      }
      const result = await runRetention(pool, {
        dryRun: !args.includes('--apply'),
        batchSize: rawBatch === null ? undefined : Number(rawBatch),
        types: parsedTypes && parsedTypes.length > 0 ? parsedTypes : null,
      });
      console.log(JSON.stringify(result, null, 2));
      // 75 — как у restore.sh: параллельный запуск не выполнен.
      if (result.status === 'locked') process.exitCode = 75;
      return;
    }

    const id = args.find((arg, index) => {
      if (arg.startsWith('--')) return false;
      const previous = args[index - 1];
      return previous !== '--actor' && previous !== '--role';
    });
    const actor = readFlag(args, 'actor');
    const role = readFlag(args, 'role');
    if (!id) throw new Error('Укажите id события.');
    if (!actor) throw new Error('Укажите --actor <admin-id>.');
    if (!role) throw new Error('Укажите --role admin|owner.');

    const result = await retryDeadOutboxEvent(pool, id, { actor, role });
    console.log(
      JSON.stringify(
        {
          requeued: result.requeued,
          id: result.event.id,
          type: result.event.type,
          status: result.event.status,
          attempts: result.event.attempts,
          nextAttemptAt: result.event.nextAttemptAt,
        },
        null,
        2,
      ),
    );
  } finally {
    await closePool(pool);
  }
}

main(process.argv.slice(2)).catch((error) => {
  const code = error?.code || error?.name || 'error';
  console.error(`worker cli: ${code}: ${error?.message || 'неизвестная ошибка'}`);
  process.exit(1);
});
