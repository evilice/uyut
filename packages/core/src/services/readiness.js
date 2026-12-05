// Readiness (US-23/T-03): что именно сломалось — БД, миграции, worker или
// очередь. Ответ — только технические коды и счётчики: без секретов, SQL,
// стеков и ПДн. Отсутствие событий в outbox само по себе не сбой.
import { query } from '../db/pool.js';
import { getOutboxQueueStats } from './outbox.js';
import { DEFAULT_WORKER_ID, getWorkerHeartbeat } from './heartbeat.js';

export const DEFAULT_HEARTBEAT_MAX_AGE_MS = 90_000;
export const DEFAULT_OUTBOX_MAX_PENDING = 1_000;
export const DEFAULT_OUTBOX_MAX_LAG_SEC = 900;

const RANK = { ok: 0, degraded: 1, failing: 2 };

function worst(checks) {
  let status = 'ok';
  for (const check of Object.values(checks)) {
    if (RANK[check.status] > RANK[status]) status = check.status;
  }
  return status;
}

function requireInt(value, name, min) {
  if (!Number.isInteger(value) || value < min) {
    throw new TypeError(`getReadiness: ${name} должен быть целым числом >= ${min}.`);
  }
}

// Любая ошибка запроса в проверке — проблема БД: наружу идёт технический
// код, а не текст исключения.
async function safeCheck(fn) {
  try {
    return await fn();
  } catch {
    return { status: 'failing', code: 'db_unavailable' };
  }
}

// Свежесть heartbeat. heartbeatMaxAgeMs=0 — мониторинг отключён оператором
// (OUTBOX_HEARTBEAT_MS=0): проверка не выполняется, статус ok.
async function checkWorker(pool, { now, workerId, heartbeatMaxAgeMs }) {
  if (heartbeatMaxAgeMs === 0) {
    return { status: 'ok', code: 'worker_monitoring_disabled' };
  }
  return safeCheck(async () => {
    const heartbeat = await getWorkerHeartbeat(pool, { workerId });
    if (!heartbeat) {
      return { status: 'failing', code: 'worker_no_heartbeat' };
    }
    const ageMs = Math.max(0, now.getTime() - heartbeat.lastSeenAt.getTime());
    const ageSec = Math.floor(ageMs / 1000);
    if (ageMs > heartbeatMaxAgeMs) {
      return { status: 'failing', code: 'worker_heartbeat_stale', ageSec };
    }
    return { status: 'ok', ageSec };
  });
}

export async function getReadiness(
  pool,
  {
    now = new Date(),
    workerId = DEFAULT_WORKER_ID,
    heartbeatMaxAgeMs = DEFAULT_HEARTBEAT_MAX_AGE_MS,
    outboxMaxPending = DEFAULT_OUTBOX_MAX_PENDING,
    outboxMaxLagSec = DEFAULT_OUTBOX_MAX_LAG_SEC,
    expectedMigrationVersion = null,
    workerOnly = false,
  } = {},
) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new TypeError('getReadiness: now должен быть Date.');
  }
  // 0 — мониторинг свежести worker отключён (OUTBOX_HEARTBEAT_MS=0).
  requireInt(heartbeatMaxAgeMs, 'heartbeatMaxAgeMs', 0);
  requireInt(outboxMaxPending, 'outboxMaxPending', 1);
  requireInt(outboxMaxLagSec, 'outboxMaxLagSec', 1);
  if (typeof workerId !== 'string' || workerId.trim() === '' || workerId.length > 64) {
    throw new TypeError('getReadiness: workerId — непустая строка до 64 символов.');
  }
  if (
    expectedMigrationVersion !== null &&
    (!Number.isInteger(expectedMigrationVersion) || expectedMigrationVersion < 1)
  ) {
    throw new TypeError('getReadiness: expectedMigrationVersion — целое >= 1 или null.');
  }

  // Без пула приём заявок выключен: readiness честно failing, health жив.
  if (!pool || typeof pool.query !== 'function') {
    return {
      status: 'failing',
      checks: { db: { status: 'failing', code: 'db_not_configured' } },
    };
  }

  const db = await safeCheck(async () => {
    await query(pool, 'SELECT 1');
    return { status: 'ok' };
  });
  if (db.status !== 'ok') {
    // Дальше ходить в БД незачем: остальные проверки неизвестны.
    return { status: 'failing', checks: { db } };
  }

  // Health worker'а (cli health, docker healthcheck): только БД и heartbeat.
  // Переполнение очереди и миграции — не отказ worker'а.
  if (workerOnly) {
    const worker = await checkWorker(pool, { now, workerId, heartbeatMaxAgeMs });
    const checks = { db, worker };
    return { status: worst(checks), checks };
  }

  const migrations = await safeCheck(async () => {
    const { rows } = await query(pool, "SELECT to_regclass('public.schema_migrations') AS present");
    if (!rows[0].present) {
      return { status: 'failing', code: 'migrations_missing' };
    }
    const applied = await query(
      pool,
      'SELECT coalesce(max(version::bigint), 0)::int AS applied FROM schema_migrations',
    );
    const version = applied.rows[0].applied;
    if (version < 1) {
      return { status: 'failing', code: 'migrations_missing' };
    }
    if (expectedMigrationVersion !== null && version < expectedMigrationVersion) {
      return {
        status: 'degraded',
        code: 'migrations_pending',
        applied: version,
        expected: expectedMigrationVersion,
      };
    }
    return { status: 'ok', applied: version };
  });

  const worker = await checkWorker(pool, { now, workerId, heartbeatMaxAgeMs });

  const outbox = await safeCheck(async () => {
    const stats = await getOutboxQueueStats(pool, { now });
    const details = {
      pending: stats.pending,
      failed: stats.failed,
      dead: stats.dead,
      oldestPendingAgeSec: stats.oldestPendingAgeSec,
    };
    if (stats.pending + stats.failed > outboxMaxPending) {
      return { status: 'failing', code: 'outbox_overflow', ...details };
    }
    if (stats.oldestPendingAgeSec > outboxMaxLagSec) {
      return { status: 'degraded', code: 'outbox_lag', ...details };
    }
    // Пустая очередь — норма: отсутствие событий не сбой.
    return { status: 'ok', ...details };
  });

  const checks = { db, migrations, worker, outbox };
  return { status: worst(checks), checks };
}

// Кэш readiness для публичного /api/ready: флуд одинаковых GET не должен
// бить в БД чаще, чем раз в ttlMs. Первый вызов после ttlMs пересчитывает
// результат; параллельные вызовы во время пересчёта могут сходить в БД.
export function createCachedReadiness(compute, { ttlMs = 5_000, now = Date.now } = {}) {
  if (typeof compute !== 'function') {
    throw new TypeError('createCachedReadiness: compute должен быть функцией.');
  }
  if (!Number.isInteger(ttlMs) || ttlMs < 0) {
    throw new TypeError('createCachedReadiness: ttlMs должен быть целым числом >= 0.');
  }
  let cachedAt = 0;
  let cached = null;
  return async () => {
    const at = now();
    if (cached !== null && at - cachedAt < ttlMs) {
      return cached;
    }
    cached = await compute();
    cachedAt = at;
    return cached;
  };
}