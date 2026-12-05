// Heartbeat и readiness (US-23/T-03) на реальной тестовой БД:
// upsert heartbeat, свежесть, миграции, переполнение и lag очереди,
// недоступная БД. Запускаются в npm run test:db.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { createPool } from '../src/db/pool.js';
import { readMigrations } from '../src/db/migrate.js';
import { resetDatabase } from '../src/db/reset.js';
import {
  DEFAULT_WORKER_ID,
  getWorkerHeartbeat,
  recordWorkerHeartbeat,
} from '../src/services/heartbeat.js';
import { getReadiness, createCachedReadiness } from '../src/services/readiness.js';
import { createTestPool, resetAndMigrate } from './helpers/db.js';

const pool = createTestPool();
const NOW = new Date('2026-12-05T12:00:00Z');
const EXPECTED_MIGRATION_VERSION = Math.max(
  ...(await readMigrations()).map((migration) => Number(migration.version)),
);

after(async () => {
  await pool.end();
});

async function insertPendingEvent(key, createdAt = NOW) {
  await pool.query(
    `INSERT INTO outbox_events (type, version, payload, status, dedupe_key, occurred_at, created_at)
     VALUES ('request.created', 1, '{}'::jsonb, 'pending', $1, $2::timestamptz, $2::timestamptz)`,
    [key, createdAt.toISOString()],
  );
}

test('heartbeat: upsert обновляет свежесть и не отбрасывает её назад', async () => {
  await resetAndMigrate(pool);
  assert.equal(await getWorkerHeartbeat(pool), null);

  await recordWorkerHeartbeat(pool, { now: NOW });
  const first = await getWorkerHeartbeat(pool);
  assert.equal(first.workerId, DEFAULT_WORKER_ID);
  assert.equal(first.lastSeenAt.toISOString(), NOW.toISOString());

  const later = new Date(NOW.getTime() + 30_000);
  await recordWorkerHeartbeat(pool, { now: later });
  assert.equal((await getWorkerHeartbeat(pool)).lastSeenAt.toISOString(), later.toISOString());

  // Рассинхрон часов: более старое значение не затирает свежесть (TD-018).
  await recordWorkerHeartbeat(pool, { now: NOW });
  assert.equal((await getWorkerHeartbeat(pool)).lastSeenAt.toISOString(), later.toISOString());
});

test('readiness: всё здорово — ok, пустая очередь не сбой', async () => {
  await resetAndMigrate(pool);
  await recordWorkerHeartbeat(pool, { now: NOW });
  const result = await getReadiness(pool, { now: NOW, expectedMigrationVersion: EXPECTED_MIGRATION_VERSION });
  assert.equal(result.status, 'ok');
  assert.equal(result.checks.db.status, 'ok');
  assert.equal(result.checks.migrations.status, 'ok');
  assert.equal(result.checks.migrations.applied, EXPECTED_MIGRATION_VERSION);
  assert.equal(result.checks.worker.status, 'ok');
  assert.equal(result.checks.outbox.status, 'ok');
  assert.equal(result.checks.outbox.pending, 0);
});

test('readiness: без пула — failing db_not_configured', async () => {
  const result = await getReadiness(null, { now: NOW });
  assert.equal(result.status, 'failing');
  assert.deepEqual(result.checks, { db: { status: 'failing', code: 'db_not_configured' } });
});

test('readiness: БД недоступна — failing db_unavailable, только проверка БД', async () => {
  // Порт 1 заведомо закрыт: соединение отклоняется быстро.
  const badPool = createPool({
    connectionString: 'postgres://uyut:uyut@127.0.0.1:1/uyut_test',
    connectionTimeoutMillis: 2000,
    onError: () => {},
  });
  try {
    const result = await getReadiness(badPool, { now: NOW });
    assert.equal(result.status, 'failing');
    assert.equal(result.checks.db.code, 'db_unavailable');
    assert.deepEqual(Object.keys(result.checks), ['db']);
    assert.equal(JSON.stringify(result).includes('127.0.0.1'), false);
  } finally {
    await badPool.end();
  }
});

test('readiness: схема без миграций — failing migrations_missing', async () => {
  await resetAndMigrate(pool);
  await resetDatabase(pool);
  const result = await getReadiness(pool, { now: NOW });
  assert.equal(result.status, 'failing');
  assert.equal(result.checks.migrations.code, 'migrations_missing');
  await resetAndMigrate(pool);
});

test('readiness: миграции старше образа — degraded migrations_pending', async () => {
  await resetAndMigrate(pool);
  await recordWorkerHeartbeat(pool, { now: NOW });
  const result = await getReadiness(pool, { now: NOW, expectedMigrationVersion: EXPECTED_MIGRATION_VERSION + 91 });
  assert.equal(result.status, 'degraded');
  assert.equal(result.checks.migrations.code, 'migrations_pending');
  assert.equal(result.checks.migrations.applied, EXPECTED_MIGRATION_VERSION);
  assert.equal(result.checks.migrations.expected, EXPECTED_MIGRATION_VERSION + 91);
});

test('readiness: worker не писал heartbeat — failing worker_no_heartbeat', async () => {
  await resetAndMigrate(pool);
  const result = await getReadiness(pool, { now: NOW });
  assert.equal(result.status, 'failing');
  assert.equal(result.checks.worker.code, 'worker_no_heartbeat');
});

test('readiness: heartbeat протух — failing worker_heartbeat_stale с возрастом', async () => {
  await resetAndMigrate(pool);
  await recordWorkerHeartbeat(pool, { now: new Date(NOW.getTime() - 120_000) });
  const result = await getReadiness(pool, { now: NOW });
  assert.equal(result.status, 'failing');
  assert.equal(result.checks.worker.code, 'worker_heartbeat_stale');
  assert.equal(result.checks.worker.ageSec, 120);
  // Порог настраивается: 120 с при лимите 180 с — ещё ok.
  const relaxed = await getReadiness(pool, { now: NOW, heartbeatMaxAgeMs: 180_000 });
  assert.equal(relaxed.checks.worker.status, 'ok');
});

test('readiness: очередь переполнена — failing outbox_overflow', async () => {
  await resetAndMigrate(pool);
  await recordWorkerHeartbeat(pool, { now: NOW });
  await insertPendingEvent('overflow:1');
  await insertPendingEvent('overflow:2');
  await insertPendingEvent('overflow:3');
  const result = await getReadiness(pool, { now: NOW, outboxMaxPending: 2 });
  assert.equal(result.status, 'failing');
  assert.equal(result.checks.outbox.code, 'outbox_overflow');
  assert.equal(result.checks.outbox.pending, 3);
});

test('readiness: старое неотправленное событие — degraded outbox_lag', async () => {
  await resetAndMigrate(pool);
  await recordWorkerHeartbeat(pool, { now: NOW });
  await insertPendingEvent('lag:old', new Date(NOW.getTime() - 1000_000));
  const result = await getReadiness(pool, { now: NOW });
  assert.equal(result.status, 'degraded');
  assert.equal(result.checks.outbox.code, 'outbox_lag');
  assert.equal(result.checks.outbox.oldestPendingAgeSec, 1000);
});

test('readiness: невалидные пороги — TypeError на старте проверки', async () => {
  await assert.rejects(() => getReadiness(pool, { heartbeatMaxAgeMs: -1 }), /heartbeatMaxAgeMs/);
  await assert.rejects(() => getReadiness(pool, { outboxMaxPending: 0 }), /outboxMaxPending/);
  await assert.rejects(() => getReadiness(pool, { outboxMaxLagSec: 0 }), /outboxMaxLagSec/);
  await assert.rejects(
    () => getReadiness(pool, { expectedMigrationVersion: 0 }),
    /expectedMigrationVersion/,
  );
  await assert.rejects(() => getReadiness(pool, { workerId: '' }), /workerId/);
});

test('readiness: heartbeatMaxAgeMs=0 отключает проверку свежести worker', async () => {
  await resetAndMigrate(pool);
  // Heartbeat нет вовсе, но мониторинг отключён оператором — не failing.
  const result = await getReadiness(pool, { now: NOW, heartbeatMaxAgeMs: 0 });
  assert.equal(result.status, 'ok');
  assert.equal(result.checks.worker.status, 'ok');
  assert.equal(result.checks.worker.code, 'worker_monitoring_disabled');
});

test('readiness: workerOnly — только БД и heartbeat, очередь и миграции не проверяются', async () => {
  await resetAndMigrate(pool);
  await recordWorkerHeartbeat(pool, { now: NOW });
  // Переполнение очереди не должно валить health worker'а.
  await pool.query(
    `INSERT INTO outbox_events (type, version, payload, status, dedupe_key, occurred_at)
     SELECT 'request.created', 1, '{}'::jsonb, 'pending', 'wo:' || g, $1::timestamptz
     FROM generate_series(1, 1001) AS g`,
    [NOW.toISOString()],
  );
  const result = await getReadiness(pool, { now: NOW, workerOnly: true });
  assert.equal(result.status, 'ok');
  assert.deepEqual(Object.keys(result.checks), ['db', 'worker']);
  // Полный readiness при этом видит переполнение.
  const full = await getReadiness(pool, { now: NOW });
  assert.equal(full.checks.outbox.code, 'outbox_overflow');
});

test('createCachedReadiness: повторные вызовы в пределах TTL не пересчитывают результат', async () => {
  let calls = 0;
  let clock = 1000;
  const cached = createCachedReadiness(
    async () => {
      calls += 1;
      return { status: 'ok', calls };
    },
    { ttlMs: 5000, now: () => clock },
  );
  const first = await cached();
  assert.equal(first.calls, 1);
  clock += 4999;
  assert.equal((await cached()).calls, 1, 'кэш жив до TTL');
  clock += 1;
  assert.equal((await cached()).calls, 2, 'после TTL пересчёт');
  assert.equal(calls, 2);
  // ttlMs=0 — кэш отключён.
  const uncached = createCachedReadiness(async () => ({ calls: ++calls }), { ttlMs: 0, now: () => clock });
  await uncached();
  await uncached();
  assert.equal(calls, 4);
});