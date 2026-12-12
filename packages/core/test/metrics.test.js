// Integration-проверки метрик (US-23/T-04): живая PostgreSQL, очередь и
// ошибки по кодам переживают рестарт (источник — БД), сбой и восстановление
// worker'а видны в числах, ПДн в сбор не попадают. Запуск: npm run test:db.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  claimOutboxBatch,
  enqueueOutbox,
  markOutboxDead,
  markOutboxFailed,
  markOutboxSent,
} from '../src/db/outbox.js';
import { createPool, withTransaction } from '../src/db/pool.js';
import { recordWorkerHeartbeat } from '../src/services/heartbeat.js';
import { collectMetrics, renderPrometheus } from '../src/services/metrics.js';
import { processOutboxBatch } from '../src/services/outbox-worker.js';
import { createRequest } from '../src/services/requests.js';
import { normalizeRequest } from '../src/domain/request-contract.js';
import { createTestPool, resetAndMigrate } from './helpers/db.js';

const pool = createTestPool();
const REQUEST_ID = '11111111-1111-4111-8111-111111111111';

after(async () => {
  await pool.end();
});

function sampleEvent(suffix) {
  return {
    type: 'request.created',
    version: 1,
    dedupeKey: `request.created:${REQUEST_ID}:${suffix}`,
    payload: {
      requestId: REQUEST_ID,
      status: 'new',
      source: 'site',
      formType: 'booking',
      serviceId: null,
      resourceId: null,
    },
    occurredAt: new Date(),
  };
}

async function seedEvents(count) {
  for (let i = 0; i < count; i += 1) {
    await withTransaction(pool, (client) => enqueueOutbox(client, sampleEvent(i)));
  }
}

test('сбор по живой БД: статусы очереди, ошибки по кодам, heartbeat', async () => {
  await resetAndMigrate(pool);
  await seedEvents(3);
  // next_attempt_at выставляется часами БД (DEFAULT now()), а claim — часами
  // процесса. Небольшой запас вперёд убирает флейк при расхождении на мс
  // (TD-018); для теста метрик это не меняет сценарий.
  const now = new Date(Date.now() + 1000);
  const claimed = await withTransaction(pool, (client) =>
    claimOutboxBatch(client, { limit: 3, now, leaseMs: 60_000 }),
  );
  assert.equal(claimed.length, 3);
  await markOutboxSent(pool, claimed[0].id, { now, claimSeq: claimed[0].claimSeq });
  await markOutboxFailed(pool, claimed[1].id, {
    code: 'delivery',
    nextAttemptAt: new Date(now.getTime() + 60_000),
    claimSeq: claimed[1].claimSeq,
  });
  await markOutboxDead(pool, claimed[2].id, { code: 'max_access', claimSeq: claimed[2].claimSeq });
  await recordWorkerHeartbeat(pool, { now: new Date(now.getTime() - 30_000) });

  const snapshot = await collectMetrics(pool, { now });
  assert.equal(snapshot.dbOk, true);
  assert.equal(snapshot.outbox.pending, 0);
  assert.equal(snapshot.outbox.failed, 1);
  assert.equal(snapshot.outbox.sent, 1);
  assert.equal(snapshot.outbox.dead, 1);
  assert.deepEqual(snapshot.outboxErrorEvents, [
    { code: 'delivery', events: 1 },
    { code: 'max_access', events: 1 },
  ]);
  assert.ok(snapshot.workerHeartbeatAgeSec >= 30);
  assert.ok(snapshot.workerHeartbeatAgeSec < 40);
});

test('сбой и восстановление: worker стоит — очередь стареет, доставка обнуляет lag', async () => {
  await resetAndMigrate(pool);
  await seedEvents(2);

  const before = await collectMetrics(pool, {});
  assert.equal(before.outbox.pending, 2);
  assert.equal(before.outbox.sent, 0);

  // Worker остановлен 15 минут: возраст старейшего события растёт.
  const stale = await collectMetrics(pool, { now: new Date(Date.now() + 15 * 60_000) });
  assert.ok(stale.outbox.oldestPendingAgeSec >= 900);
  assert.equal(stale.outbox.due, 2);

  // Worker поднят и доставил оба события.
  const summary = await processOutboxBatch({ pool, deliver: async () => {} });
  assert.equal(summary.sent, 2);
  const after = await collectMetrics(pool, {});
  assert.equal(after.outbox.pending, 0);
  assert.equal(after.outbox.sent, 2);
  assert.equal(after.outbox.oldestPendingAgeSec, 0);
  assert.deepEqual(after.outboxErrorEvents, []);
});

test('испорченный last_error не становится меткой: unknown, без текста клиента', async () => {
  await resetAndMigrate(pool);
  await seedEvents(1);
  const now = new Date();
  const [claimed] = await withTransaction(pool, (client) =>
    claimOutboxBatch(client, { limit: 1, now, leaseMs: 60_000 }),
  );
  await markOutboxDead(pool, claimed.id, { code: 'delivery', claimSeq: claimed.claimSeq });
  // Испорченная строка в обход allowlist сервиса: сбор обязан нормализовать.
  await pool.query(
    `UPDATE outbox_events SET last_error = 'Анна, +7 908 540-38-88' WHERE id = $1`,
    [claimed.id],
  );

  const snapshot = await collectMetrics(pool, { now });
  assert.deepEqual(snapshot.outboxErrorEvents, [{ code: 'unknown', events: 1 }]);
  const text = renderPrometheus(snapshot);
  assert.equal(text.includes('Анна'), false);
  assert.equal(text.includes('540-38-88'), false);
});

test('БД недоступна: dbOk false, метрики процесса живут', async () => {
  const downPool = createPool({
    connectionString: 'postgres://uyut:uyut@127.0.0.1:1/uyut_test',
    connectionTimeoutMillis: 2000,
    onError: () => {},
  });
  try {
    const snapshot = await collectMetrics(downPool, {});
    assert.equal(snapshot.dbOk, false);
    assert.equal(snapshot.outbox, null);
    assert.equal(snapshot.requests, null);
    assert.ok(snapshot.process.rssBytes > 0);
    assert.match(renderPrometheus(snapshot), /uyut_metrics_db_ok 0/);
  } finally {
    await downPool.end();
  }
});

test('ПДн заявки не попадают в метрики и рендер', async () => {
  await resetAndMigrate(pool);
  const normalized = normalizeRequest(
    {
      formType: 'booking',
      _honey: '',
      name: 'Анна',
      contact: 'Телефон',
      phone: '+7 (908) 540-38-88',
      workshop: 'Гончарный круг',
      people: '2',
      date: '2027-12-05T12:00',
      comment: 'Хотим впервые',
      personalDataConsent: 'Да',
    },
    { now: new Date(), source: 'site' },
  );
  assert.equal(normalized.ok, true);
  await createRequest(normalized.value, { pool, idempotencyKey: 'metrics-pii' });

  const snapshot = await collectMetrics(pool, {});
  const json = JSON.stringify(snapshot);
  const text = renderPrometheus(snapshot);
  for (const output of [json, text]) {
    assert.equal(output.includes('Анна'), false);
    assert.equal(output.includes('540-38-88'), false);
    assert.equal(output.includes('Хотим впервые'), false);
  }
  assert.equal(snapshot.outbox.pending, 1);
  // Аудит создания заявки виден счётчиком (TD-015), без текста клиента.
  assert.ok(snapshot.auditEventsTotal >= 1);
  // Очередь заявок (US-02/T-06): только числа и статусы.
  assert.ok(snapshot.requests.total >= 1);
  assert.ok(snapshot.requests.untriaged >= 1);
  assert.ok(snapshot.requests.oldestUntriagedAgeSec >= 0);
  assert.deepEqual(snapshot.requests.statusCounts, [{ status: 'new', count: 1 }]);
});
