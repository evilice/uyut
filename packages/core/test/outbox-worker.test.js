// Integration-проверки worker'а outbox (US-05/T-03): аренда и SKIP LOCKED,
// повторы с backoff, dead-letter, max attempts, ручной повтор, метрики и
// graceful shutdown.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  claimOutboxBatch,
  markOutboxDead,
  markOutboxSent,
  renewOutboxClaim,
} from '../src/db/outbox.js';
import { withTransaction } from '../src/db/pool.js';
import {
  createOutboxWorker,
  getOutboxWorkerErrors,
  processOutboxBatch,
} from '../src/services/outbox-worker.js';
import {
  getOutboxQueueStats,
  retryDeadOutboxEvent,
} from '../src/services/outbox.js';
import { createTestPool, resetAndMigrate, withRollback } from './helpers/db.js';

const pool = createTestPool();
const T0 = new Date('2026-12-02T10:00:00Z');
const REQUEST_ID = '11111111-1111-4111-8111-111111111111';

after(async () => {
  await pool.end();
});

function createdPayload() {
  return {
    requestId: REQUEST_ID,
    status: 'new',
    source: 'site',
    formType: 'booking',
    serviceId: null,
    resourceId: null,
  };
}

async function insertEvent({
  key = 'request.created:worker',
  status = 'pending',
  attempts = 0,
  nextAttemptAt = T0,
  lastError = null,
  payload = createdPayload(),
  sentAt = null,
  createdAt = T0,
} = {}) {
  const { rows } = await pool.query(
    `INSERT INTO outbox_events
       (type, version, payload, status, attempts, next_attempt_at, last_error,
        dedupe_key, occurred_at, created_at, sent_at)
     VALUES ('request.created', 1, $1::jsonb, $2, $3, $4, $5, $6, $7, $9, $8)
     RETURNING id`,
    [
      JSON.stringify(payload),
      status,
      attempts,
      nextAttemptAt.toISOString(),
      lastError,
      key,
      T0.toISOString(),
      sentAt === null ? null : sentAt.toISOString(),
      createdAt.toISOString(),
    ],
  );
  return rows[0].id;
}

async function loadEvent(id) {
  const { rows } = await pool.query('SELECT * FROM outbox_events WHERE id = $1', [id]);
  return rows[0];
}

test('worker отправляет готовые события и очищает payload', async () => {
  await resetAndMigrate(pool);
  const dueId = await insertEvent({ key: 'request.created:due' });
  const futureId = await insertEvent({
    key: 'request.created:future',
    nextAttemptAt: new Date(T0.getTime() + 60 * 60 * 1000),
  });

  const delivered = [];
  const summary = await processOutboxBatch({
    pool,
    deliver: async (event) => delivered.push(event),
    now: () => T0,
  });

  assert.deepEqual(summary, {
    claimed: 1,
    sent: 1,
    failed: 0,
    dead: 0,
    skipped: 0,
    stateErrors: 0,
  });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].id, dueId);

  const due = await loadEvent(dueId);
  assert.equal(due.status, 'sent');
  assert.equal(due.attempts, 1);
  assert.deepEqual(due.payload, {});
  assert.equal(due.last_error, null);
  assert.equal(due.sent_at.toISOString(), T0.toISOString());

  const future = await loadEvent(futureId);
  assert.equal(future.status, 'pending');
  assert.equal(future.attempts, 0);
});

test('временная ошибка уходит в failed с backoff и later повторяется', async () => {
  await resetAndMigrate(pool);
  const id = await insertEvent({ key: 'request.created:retry' });
  const errorsBefore = getOutboxWorkerErrors().find((item) => item.code === 'network')?.errors ?? 0;

  const first = await processOutboxBatch({
    pool,
    deliver: async () => {
      throw Object.assign(new Error('call 9085403888'), { code: 'network' });
    },
    now: () => T0,
    retryBaseMs: 1000,
    retryMaxMs: 60000,
    random: () => 0.5,
  });
  assert.equal(first.failed, 1);

  const failed = await loadEvent(id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.attempts, 1);
  assert.equal(failed.last_error, 'network');
  assert.equal(failed.next_attempt_at.toISOString(), new Date(T0.getTime() + 1000).toISOString());
  assert.ok(!String(failed.last_error).includes('9085403888'));

  const tooEarly = await processOutboxBatch({
    pool,
    deliver: async () => {
      throw new Error('не должен вызываться');
    },
    now: () => new Date(T0.getTime() + 500),
  });
  assert.equal(tooEarly.claimed, 0);

  const retried = await processOutboxBatch({
    pool,
    deliver: async () => {},
    now: () => new Date(T0.getTime() + 1001),
  });
  assert.equal(retried.sent, 1);

  const sent = await loadEvent(id);
  assert.equal(sent.status, 'sent');
  assert.equal(sent.attempts, 2);
  assert.equal(sent.last_error, null);
  assert.deepEqual(sent.payload, {});

  const errorsAfter = getOutboxWorkerErrors().find((item) => item.code === 'network')?.errors ?? 0;
  assert.equal(errorsAfter, errorsBefore + 1);
});

test('постоянная ошибка сразу уходит в dead и больше не выбирается', async () => {
  await resetAndMigrate(pool);
  const id = await insertEvent({ key: 'request.created:permanent' });

  const summary = await processOutboxBatch({
    pool,
    deliver: async () => {
      throw Object.assign(new Error('forbidden'), { status: 403 });
    },
    now: () => T0,
  });
  assert.equal(summary.dead, 1);

  const dead = await loadEvent(id);
  assert.equal(dead.status, 'dead');
  assert.equal(dead.attempts, 1);
  assert.equal(dead.last_error, 'http_403');

  const later = await processOutboxBatch({
    pool,
    deliver: async () => {
      throw new Error('не должен вызываться');
    },
    now: () => new Date(T0.getTime() + 24 * 60 * 60 * 1000),
  });
  assert.equal(later.claimed, 0);
});

test('исчерпанные попытки не отправляются повторно и становятся dead', async () => {
  await resetAndMigrate(pool);
  const id = await insertEvent({ key: 'request.created:exhausted', attempts: 3 });
  let called = false;

  const summary = await processOutboxBatch({
    pool,
    deliver: async () => {
      called = true;
    },
    maxAttempts: 3,
    now: () => T0,
  });

  assert.equal(called, false);
  assert.equal(summary.dead, 1);
  const dead = await loadEvent(id);
  assert.equal(dead.status, 'dead');
  assert.equal(dead.attempts, 4);
  assert.equal(dead.last_error, 'attempts_exhausted');
});

test('ошибка на последней попытке переводит событие в dead', async () => {
  await resetAndMigrate(pool);
  const id = await insertEvent({ key: 'request.created:last-attempt', attempts: 2 });

  const summary = await processOutboxBatch({
    pool,
    deliver: async () => {
      throw Object.assign(new Error('timeout'), { code: 'timeout' });
    },
    maxAttempts: 3,
    now: () => T0,
  });
  assert.equal(summary.dead, 1);
  assert.equal(summary.failed, 0);

  const dead = await loadEvent(id);
  assert.equal(dead.status, 'dead');
  assert.equal(dead.attempts, 3);
  assert.equal(dead.last_error, 'timeout');
});

test('SKIP LOCKED не отдаёт одно событие двум worker\'ам', async () => {
  await resetAndMigrate(pool);
  await insertEvent({ key: 'request.created:locked' });

  await withRollback(pool, async (firstClient) => {
    const first = await claimOutboxBatch(firstClient, { limit: 1, now: T0, leaseMs: 60000 });
    assert.equal(first.length, 1);

    const second = await withRollback(pool, (secondClient) =>
      claimOutboxBatch(secondClient, { limit: 1, now: T0, leaseMs: 60000 }),
    );
    assert.equal(second.length, 0, 'второй worker не должен взять занятое событие');
  });
});

test('аренда истёкшего claim возвращает событие в работу после рестарта', async () => {
  await resetAndMigrate(pool);
  const id = await insertEvent({ key: 'request.created:lease' });

  // Worker захватил событие и упал до доставки.
  await withTransaction(pool, (client) =>
    claimOutboxBatch(client, { limit: 1, now: T0, leaseMs: 5000 }),
  );

  const early = await processOutboxBatch({
    pool,
    deliver: async () => {
      throw new Error('не должен вызываться');
    },
    now: () => new Date(T0.getTime() + 1000),
  });
  assert.equal(early.claimed, 0);

  const resumed = await processOutboxBatch({
    pool,
    deliver: async () => {},
    now: () => new Date(T0.getTime() + 5001),
  });
  assert.equal(resumed.sent, 1);
  assert.equal((await loadEvent(id)).attempts, 2);
});

test('устаревший worker не перезаписывает состояние после истечения аренды', async () => {
  await resetAndMigrate(pool);
  const id = await insertEvent({ key: 'request.created:fencing' });

  const [first] = await withTransaction(pool, (client) =>
    claimOutboxBatch(client, { limit: 1, now: T0, leaseMs: 1000 }),
  );
  assert.equal(first.attempts, 1);
  assert.equal(first.claimSeq, 1);

  // Аренда истекла, событие забрал второй worker.
  const [second] = await withTransaction(pool, (client) =>
    claimOutboxBatch(client, {
      limit: 1,
      now: new Date(T0.getTime() + 1001),
      leaseMs: 1000,
    }),
  );
  assert.equal(second.attempts, 2);
  assert.equal(second.claimSeq, 2);

  assert.equal(
    await renewOutboxClaim(pool, id, {
      claimSeq: first.claimSeq,
      now: new Date(T0.getTime() + 1001),
      leaseMs: 1000,
    }),
    false,
    'stale renewal не должен продлевать чужую аренду',
  );
  assert.equal(
    await renewOutboxClaim(pool, id, {
      claimSeq: second.claimSeq,
      now: new Date(T0.getTime() + 1001),
      leaseMs: 1000,
    }),
    true,
  );

  // Старый worker завершил доставку и пытается записать sent.
  assert.equal(
    await markOutboxSent(pool, id, {
      now: new Date(T0.getTime() + 1002),
      claimSeq: first.claimSeq,
    }),
    null,
    'stale sent не должен перезаписать состояние',
  );
  assert.equal((await loadEvent(id)).status, 'pending');

  // Актуальный владелец аренды может зафиксировать dead.
  const dead = await markOutboxDead(pool, id, {
    code: 'timeout',
    claimSeq: second.claimSeq,
  });
  assert.equal(dead.status, 'dead');

  // Ручной повтор сбрасывает attempts, но не claim_seq: старая аренда A не
  // должна совпасть с новой арендой C.
  await retryDeadOutboxEvent(pool, id, { actor: 'admin-1', role: 'admin', now: T0 });
  const [third] = await withTransaction(pool, (client) =>
    claimOutboxBatch(client, {
      limit: 1,
      now: new Date(T0.getTime() + 1003),
      leaseMs: 1000,
    }),
  );
  assert.equal(third.attempts, 1);
  assert.equal(third.claimSeq, 3);

  assert.equal(
    await markOutboxSent(pool, id, {
      now: new Date(T0.getTime() + 1004),
      claimSeq: first.claimSeq,
    }),
    null,
    'старая аренда не должна перезаписать ручной повтор',
  );
  assert.equal(
    await markOutboxDead(pool, id, {
      code: 'timeout',
      claimSeq: second.claimSeq,
    }),
    null,
    'аренда B после ручного повтора тоже устарела',
  );
  assert.equal((await loadEvent(id)).status, 'failed');

  const sent = await markOutboxSent(pool, id, {
    now: new Date(T0.getTime() + 1005),
    claimSeq: third.claimSeq,
  });
  assert.equal(sent.status, 'sent');
});

test('stop дожидается текущей доставки и не теряет взятую пачку', async () => {
  await resetAndMigrate(pool);
  const id = await insertEvent({ key: 'request.created:shutdown' });

  let releaseDelivery;
  const deliveryGate = new Promise((resolve) => {
    releaseDelivery = resolve;
  });
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });

  const worker = createOutboxWorker({
    pool,
    deliver: async () => {
      markStarted();
      await deliveryGate;
    },
    pollIntervalMs: 5,
    now: () => T0,
  });

  worker.start();
  await started;

  const stopping = worker.stop();
  releaseDelivery();
  await stopping;

  const event = await loadEvent(id);
  assert.equal(event.status, 'sent');
  assert.equal(event.attempts, 1);
});

test('heartbeat приходит, пока deliver ещё выполняется', async () => {
  await resetAndMigrate(pool);
  const id = await insertEvent({ key: 'request.created:heartbeat' });

  let releaseDelivery;
  const deliveryGate = new Promise((resolve) => {
    releaseDelivery = resolve;
  });
  let deliveryStarted;
  const started = new Promise((resolve) => {
    deliveryStarted = resolve;
  });
  let heartbeatResolve;
  const heartbeat = new Promise((resolve) => {
    heartbeatResolve = resolve;
  });

  const worker = createOutboxWorker({
    pool,
    deliver: async () => {
      deliveryStarted();
      await deliveryGate;
    },
    pollIntervalMs: 5,
    heartbeatIntervalMs: 10,
    now: () => T0,
    onHeartbeat: (payload) => heartbeatResolve(payload),
  });

  worker.start();
  await started;
  const payload = await heartbeat;
  assert.equal(payload.lastSummary, null, 'heartbeat не ждёт завершения пачки');

  releaseDelivery();
  await worker.stop();
  assert.equal((await loadEvent(id)).status, 'sent');
});

test('ручной повтор dead-letter возвращает событие в очередь и пишет аудит', async () => {
  await resetAndMigrate(pool);
  const id = await insertEvent({
    key: 'request.created:dead',
    status: 'dead',
    attempts: 5,
    lastError: 'http_403',
  });

  const result = await retryDeadOutboxEvent(pool, id, {
    actor: 'admin-1',
    role: 'admin',
    now: T0,
  });
  assert.equal(result.requeued, true);
  assert.equal(result.event.id, id);
  assert.equal(result.event.status, 'failed');
  assert.equal(result.event.attempts, 0);
  assert.equal(result.event.lastError, null);
  assert.equal(result.event.nextAttemptAt, T0.toISOString());

  const row = await loadEvent(id);
  assert.equal(row.status, 'failed');
  assert.equal(row.attempts, 0);
  assert.equal(row.last_error, null);

  const audit = await pool.query(
    `SELECT actor, source, action, entity_type, entity_id, "before", "after", context
       FROM audit_events
      WHERE action = 'outbox.dead_retry'`,
  );
  assert.equal(audit.rowCount, 1);
  assert.equal(audit.rows[0].actor, 'admin-1');
  assert.equal(audit.rows[0].source, 'admin_ui');
  assert.equal(audit.rows[0].entity_type, 'outbox_event');
  assert.equal(audit.rows[0].entity_id, id);
  assert.equal(audit.rows[0].before.status, 'dead');
  assert.equal(audit.rows[0].after.status, 'failed');
  assert.deepEqual(audit.rows[0].context, { result: 'requeued' });

  await assert.rejects(
    () => retryDeadOutboxEvent(pool, id, { actor: 'admin-1', role: 'admin', now: T0 }),
    (error) => error.code === 'outbox_not_dead' && error.status === 409,
  );
});

test('ручной повтор dead-letter проверяет роль и существование события', async () => {
  await resetAndMigrate(pool);
  const id = await insertEvent({ key: 'request.created:role', status: 'dead' });

  await assert.rejects(
    () => retryDeadOutboxEvent(pool, id, { actor: 'user-1', role: 'user', now: T0 }),
    (error) => error.code === 'role_forbidden' && error.status === 403,
  );
  await assert.rejects(
    () =>
      retryDeadOutboxEvent(pool, '99999999-9999-4999-8999-999999999999', {
        actor: 'admin-1',
        role: 'owner',
        now: T0,
      }),
    (error) => error.code === 'outbox_not_found' && error.status === 404,
  );
});

test('getOutboxQueueStats показывает lag, due, dead и попытки', async () => {
  await resetAndMigrate(pool);
  const old = new Date(T0.getTime() - 120_000);
  await insertEvent({ key: 'request.created:stats-due', nextAttemptAt: old, createdAt: old });
  await insertEvent({
    key: 'request.created:stats-future',
    status: 'failed',
    attempts: 8,
    nextAttemptAt: new Date(T0.getTime() + 60_000),
  });
  await insertEvent({ key: 'request.created:stats-dead', status: 'dead', attempts: 3 });
  await insertEvent({
    key: 'request.created:stats-sent',
    status: 'sent',
    attempts: 1,
    sentAt: T0,
    payload: {},
  });

  const stats = await getOutboxQueueStats(pool, { now: T0, maxAttempts: 8 });
  assert.deepEqual(stats, {
    total: 4,
    pending: 1,
    failed: 1,
    sent: 1,
    dead: 1,
    due: 1,
    exhausted: 1,
    oldestPendingAt: old.toISOString(),
    oldestPendingAgeSec: 120,
    nextDueAt: old.toISOString(),
    maxAttempts: 8,
  });
});

test('цикл worker\'а останавливается по stop и отдаёт heartbeat', async () => {
  await resetAndMigrate(pool);
  let resolveHeartbeat;
  const heartbeat = new Promise((resolve) => {
    resolveHeartbeat = resolve;
  });

  const worker = createOutboxWorker({
    pool,
    deliver: async () => {},
    pollIntervalMs: 5,
    heartbeatIntervalMs: 0,
    now: () => T0,
    onHeartbeat: (payload) => resolveHeartbeat(payload),
  });

  worker.start();
  const payload = await heartbeat;
  assert.equal(payload.lastSummary.claimed, 0);
  assert.deepEqual(payload.totals, { sent: 0, failed: 0, dead: 0, stateErrors: 0 });

  await worker.stop();
  assert.equal(worker.stopped, true);
});

// Учения US-23/T-06: два worker'а, сбитые часы, MAX 401.

test('учение: два живых worker\'а не создают дублей и не теряют события', async () => {
  await resetAndMigrate(pool);
  const keys = [];
  for (let i = 0; i < 30; i += 1) {
    const key = `request.created:drill-${i}`;
    keys.push(key);
    await insertEvent({ key });
  }

  const deliveries = new Map();
  const messages = new Set();
  const deliver = async (event) => {
    deliveries.set(event.dedupeKey, (deliveries.get(event.dedupeKey) ?? 0) + 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    messages.add(event.dedupeKey);
  };

  const workers = [0, 1].map(() =>
    createOutboxWorker({
      pool,
      deliver,
      pollIntervalMs: 5,
      batchSize: 5,
      leaseMs: 10_000,
      heartbeatIntervalMs: 0,
      now: () => new Date(),
    }),
  );
  workers.forEach((worker) => worker.start());

  const deadline = Date.now() + 15_000;
  for (;;) {
    const stats = await getOutboxQueueStats(pool, { now: new Date() });
    if (stats.sent === keys.length || Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await Promise.all(workers.map((worker) => worker.stop()));

  const stats = await getOutboxQueueStats(pool, { now: new Date() });
  assert.equal(stats.sent, keys.length, 'все события доставлены');
  assert.equal(stats.dead, 0);
  assert.equal(stats.pending + stats.failed, 0);
  assert.equal(messages.size, keys.length);
  for (const key of keys) {
    assert.equal(deliveries.get(key), 1, `дубль доставки: ${key}`);
  }
});

test('учение: часы worker\'а впереди — ранняя аренда, повторный deliver и fencing', async () => {
  await resetAndMigrate(pool);
  const id = await insertEvent({ key: 'request.created:skew' });

  const deliveries = [];

  // Worker A захватил событие и «завис» в deliver: аренда 60 с от часов A.
  let releaseA;
  const gate = new Promise((resolve) => {
    releaseA = resolve;
  });
  let aStarted;
  const started = new Promise((resolve) => {
    aStarted = resolve;
  });
  const batchA = processOutboxBatch({
    pool,
    deliver: async () => {
      aStarted();
      await gate;
      deliveries.push('A');
    },
    leaseMs: 60_000,
    now: () => T0,
  });
  await started;

  // Часы worker B на 120 с впереди: аренда A выглядит истёкшей, B забирает
  // событие и доставляет его (TD-018: аренда считается по часам приложения).
  const summaryB = await processOutboxBatch({
    pool,
    deliver: async () => {
      deliveries.push('B');
    },
    leaseMs: 60_000,
    now: () => new Date(T0.getTime() + 120_000),
  });
  assert.equal(summaryB.sent, 1);

  releaseA();
  const summaryA = await batchA;
  // Доставка A состоялась, но запись sent отбивается fencing по claim_seq.
  assert.equal(summaryA.sent, 0);
  assert.equal(summaryA.skipped, 1);

  const event = await loadEvent(id);
  assert.equal(event.status, 'sent');
  // At-least-once: deliver вызван дважды. Дедупликация доставки живёт только
  // в памяти одного процесса адаптера (TD-020): между разными процессами при
  // рассинхроне часов дубль дойдёт до MAX. Поэтому R1 — один worker на хост
  // и NTP; fencing защищает только состояние в БД, не канал доставки.
  assert.deepEqual([...deliveries].sort(), ['A', 'B'], 'at-least-once: deliver вызван дважды');
});

test('MAX 401 (отозванный токен) сразу уходит в dead с http_401', async () => {
  await resetAndMigrate(pool);
  const id = await insertEvent({ key: 'request.created:auth401' });

  const summary = await processOutboxBatch({
    pool,
    deliver: async () => {
      throw Object.assign(new Error('unauthorized'), { status: 401 });
    },
    now: () => T0,
  });
  assert.equal(summary.dead, 1);

  const dead = await loadEvent(id);
  assert.equal(dead.status, 'dead');
  assert.equal(dead.last_error, 'http_401');

  const later = await processOutboxBatch({
    pool,
    deliver: async () => {
      throw new Error('не должен вызываться');
    },
    now: () => new Date(T0.getTime() + 24 * 60 * 60 * 1000),
  });
  assert.equal(later.claimed, 0, 'dead не выбирается повторно');
});
