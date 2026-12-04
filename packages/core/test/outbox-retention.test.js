// Retention outbox (US-05/T-06): dry-run и удаление только отправленных
// событий старше явной границы по sent_at. Очередь и dead-letter не трогаются.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { pruneSentOutboxEvents } from '../src/services/outbox.js';
import { createTestPool, resetAndMigrate } from './helpers/db.js';

const pool = createTestPool();
const T0 = new Date('2026-12-02T10:00:00Z');
const CUTOFF = new Date('2026-12-02T00:00:00Z');
const OLD_CREATED = new Date('2026-10-01T00:00:00Z');

after(async () => {
  await pool.end();
});

async function insertEvent({
  key,
  status = 'pending',
  createdAt = T0,
  sentAt = null,
}) {
  const { rows } = await pool.query(
    `INSERT INTO outbox_events
       (type, version, payload, status, dedupe_key, occurred_at, created_at, sent_at)
     VALUES ('alert.raised', 1, '{}'::jsonb, $1, $2, $3::timestamptz, $4::timestamptz, $5::timestamptz)
     RETURNING id`,
    [
      status,
      key,
      T0.toISOString(),
      createdAt.toISOString(),
      sentAt === null ? null : sentAt.toISOString(),
    ],
  );
  return rows[0].id;
}

async function loadStatuses() {
  const { rows } = await pool.query(
    'SELECT dedupe_key, status FROM outbox_events ORDER BY dedupe_key',
  );
  return rows.map((row) => `${row.dedupe_key}:${row.status}`);
}

test('dry-run считает только доставленные события старше границы и ничего не удаляет', async () => {
  await resetAndMigrate(pool);
  await insertEvent({
    key: 'sent:old',
    status: 'sent',
    createdAt: OLD_CREATED,
    sentAt: new Date(CUTOFF.getTime() - 1),
  });
  // Создано давно, но доставлено после границы: срок хранения ещё не истёк.
  await insertEvent({
    key: 'sent:recent-delivery',
    status: 'sent',
    createdAt: OLD_CREATED,
    sentAt: T0,
  });
  await insertEvent({
    key: 'sent:boundary',
    status: 'sent',
    createdAt: OLD_CREATED,
    sentAt: CUTOFF,
  });
  await insertEvent({ key: 'pending:old', createdAt: OLD_CREATED });
  await insertEvent({ key: 'failed:old', status: 'failed', createdAt: OLD_CREATED });
  await insertEvent({ key: 'dead:old', status: 'dead', createdAt: OLD_CREATED });

  const result = await pruneSentOutboxEvents(pool, { sentBefore: CUTOFF });
  assert.deepEqual(result, { dryRun: true, matched: 1, deleted: 0 });
  assert.deepEqual(await loadStatuses(), [
    'dead:old:dead',
    'failed:old:failed',
    'pending:old:pending',
    'sent:boundary:sent',
    'sent:old:sent',
    'sent:recent-delivery:sent',
  ]);
});

test('удаляет только доставленные события строго старше границы', async () => {
  await resetAndMigrate(pool);
  const oldSent = await insertEvent({
    key: 'sent:old',
    status: 'sent',
    createdAt: OLD_CREATED,
    sentAt: new Date(CUTOFF.getTime() - 1),
  });
  await insertEvent({
    key: 'sent:recent-delivery',
    status: 'sent',
    createdAt: OLD_CREATED,
    sentAt: T0,
  });
  await insertEvent({
    key: 'sent:boundary',
    status: 'sent',
    createdAt: OLD_CREATED,
    sentAt: CUTOFF,
  });
  await insertEvent({ key: 'pending:old', createdAt: OLD_CREATED });
  await insertEvent({ key: 'failed:old', status: 'failed', createdAt: OLD_CREATED });
  await insertEvent({ key: 'dead:old', status: 'dead', createdAt: OLD_CREATED });

  const result = await pruneSentOutboxEvents(pool, {
    sentBefore: CUTOFF,
    dryRun: false,
  });
  assert.deepEqual(result, { dryRun: false, matched: 1, deleted: 1 });

  const { rows } = await pool.query('SELECT id FROM outbox_events WHERE id = $1', [oldSent]);
  assert.equal(rows.length, 0, 'старое доставленное событие удалено');
  assert.deepEqual(await loadStatuses(), [
    'dead:old:dead',
    'failed:old:failed',
    'pending:old:pending',
    'sent:boundary:sent',
    'sent:recent-delivery:sent',
  ]);
});

test('удаляет пачками, идемпотентен и не трогает неотправленные', async () => {
  await resetAndMigrate(pool);
  for (let index = 0; index < 3; index += 1) {
    await insertEvent({
      key: `sent:old:${index}`,
      status: 'sent',
      createdAt: OLD_CREATED,
      sentAt: new Date(CUTOFF.getTime() - 1000 + index),
    });
  }
  const pending = await insertEvent({ key: 'pending:old', createdAt: OLD_CREATED });

  const first = await pruneSentOutboxEvents(pool, {
    sentBefore: CUTOFF,
    dryRun: false,
    limit: 2,
  });
  assert.deepEqual(first, { dryRun: false, matched: 2, deleted: 2 });

  const second = await pruneSentOutboxEvents(pool, {
    sentBefore: CUTOFF,
    dryRun: false,
    limit: 2,
  });
  assert.deepEqual(second, { dryRun: false, matched: 1, deleted: 1 });

  const third = await pruneSentOutboxEvents(pool, {
    sentBefore: CUTOFF,
    dryRun: false,
    limit: 2,
  });
  assert.deepEqual(third, { dryRun: false, matched: 0, deleted: 0 });

  const { rows } = await pool.query('SELECT id, status FROM outbox_events');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, pending);
  assert.equal(rows[0].status, 'pending');
});

test('миграция создаёт частичный индекс по sent_at для retention', async () => {
  await resetAndMigrate(pool);
  const { rows } = await pool.query(
    `SELECT indexdef
       FROM pg_indexes
      WHERE schemaname = 'public'
        AND tablename = 'outbox_events'
        AND indexname = 'outbox_events_sent_retention_idx'`,
  );
  assert.equal(rows.length, 1);
  assert.ok(rows[0].indexdef.includes('(sent_at)'));
  assert.ok(rows[0].indexdef.includes("status = 'sent'"));
});

test('проверяет пул, границу и лимит', async () => {
  await resetAndMigrate(pool);

  await assert.rejects(() => pruneSentOutboxEvents(null, { sentBefore: CUTOFF }), /нужен пул/);
  await assert.rejects(
    () => pruneSentOutboxEvents(pool, { sentBefore: '2026-12-02' }),
    /sentBefore должен быть Date/,
  );
  await assert.rejects(
    () => pruneSentOutboxEvents(pool, { sentBefore: new Date('invalid') }),
    /sentBefore должен быть Date/,
  );
  for (const limit of [0, -1, 1.5, 10001]) {
    await assert.rejects(
      () => pruneSentOutboxEvents(pool, { sentBefore: CUTOFF, limit }),
      /limit должен быть целым числом/,
    );
  }
  await assert.rejects(
    () => pruneSentOutboxEvents(pool, { sentBefore: CUTOFF, dryRun: 'yes' }),
    /dryRun должен быть boolean/,
  );
});
