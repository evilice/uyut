// Integration-проверки outbox (US-05/T-02): схема, producer в транзакции,
// дедупликация, отсутствие ПДн в payload, откат и минимальные метрики.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { appendAudit } from '../src/db/audit.js';
import { enqueueOutbox } from '../src/db/outbox.js';
import { withTransaction } from '../src/db/pool.js';
import { insertRequest, insertStatusHistory } from '../src/db/requests.js';
import {
  CURRENT_CONSENT_VERSION,
  normalizeRequest,
} from '../src/domain/request-contract.js';
import { createRequest, transitionRequest } from '../src/services/requests.js';
import { getOutboxStats } from '../src/services/outbox.js';
import { createTestPool, resetAndMigrate } from './helpers/db.js';

const pool = createTestPool();
const CREATED_AT = new Date('2026-12-02T09:00:00Z');
const ACTION_AT = new Date('2026-12-02T10:00:00Z');
const REQUEST_ID = '11111111-1111-4111-8111-111111111111';

const RAW = {
  formType: 'booking',
  _honey: '',
  name: 'Анна',
  contact: 'Телефон',
  phone: '+7 (908) 540-38-88',
  workshop: 'Гончарный круг',
  people: '2',
  date: '2026-12-05T12:00',
  comment: 'Хотим впервые',
  personalDataConsent: 'Да',
};

after(async () => {
  await pool.end();
});

function requestValue(overrides = {}) {
  const normalized = normalizeRequest(
    { ...RAW, ...overrides },
    { now: CREATED_AT, consentVersion: CURRENT_CONSENT_VERSION, source: 'site' },
  );
  assert.equal(normalized.ok, true, `нормализация не прошла: ${normalized.code}`);
  return normalized.value;
}

async function count(table) {
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${table}`);
  return rows[0].n;
}

async function createNew(idempotencyKey = 'outbox-seed') {
  const { request } = await createRequest(requestValue(), {
    pool,
    idempotencyKey,
    now: CREATED_AT,
  });
  return request;
}

function sampleEvent(overrides = {}) {
  return {
    type: 'request.created',
    version: 1,
    dedupeKey: `request.created:${REQUEST_ID}`,
    payload: {
      requestId: REQUEST_ID,
      status: 'new',
      source: 'site',
      formType: 'booking',
      serviceId: null,
      resourceId: null,
    },
    occurredAt: CREATED_AT,
    ...overrides,
  };
}

test('миграция создаёт очередь и её ограничения', async () => {
  await resetAndMigrate(pool);

  const columns = await pool.query(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_name = 'outbox_events'`,
  );
  const names = new Set(columns.rows.map((row) => row.column_name));
  for (const name of [
    'id',
    'type',
    'version',
    'payload',
    'status',
    'attempts',
    'claim_seq',
    'next_attempt_at',
    'last_error',
    'dedupe_key',
    'occurred_at',
    'created_at',
    'sent_at',
  ]) {
    assert.ok(names.has(name), `нет колонки ${name}`);
  }

  const indexes = await pool.query(
    `SELECT indexname FROM pg_indexes
      WHERE tablename = 'outbox_events'
      ORDER BY indexname`,
  );
  const indexNames = indexes.rows.map((row) => row.indexname);
  assert.ok(indexNames.includes('outbox_events_dedupe_key_unique'));
  assert.ok(indexNames.includes('outbox_events_due_idx'));

  // Новое событие готово к отправке по умолчанию.
  const inserted = await pool.query(
    `INSERT INTO outbox_events (type, version, dedupe_key, occurred_at)
     VALUES ('alert.raised', 1, 'alert.raised:test', now())
     RETURNING status, attempts, payload, sent_at`,
  );
  assert.deepEqual(inserted.rows[0], {
    status: 'pending',
    attempts: 0,
    payload: {},
    sent_at: null,
  });

  await assert.rejects(
    () =>
      pool.query(
        `INSERT INTO outbox_events (type, version, dedupe_key, occurred_at)
         VALUES ('alert.raised', 1, 'alert.raised:test', now())`,
      ),
    /outbox_events_dedupe_key_unique/,
    'dedupe_key должен быть уникальным',
  );
  await assert.rejects(
    () =>
      pool.query(
        `INSERT INTO outbox_events (type, version, dedupe_key, occurred_at)
         VALUES ('Alert Raised', 1, 'alert.raised:bad', now())`,
      ),
    /outbox_events_type_format/,
  );
  await assert.rejects(
    () =>
      pool.query(
        `INSERT INTO outbox_events (type, version, payload, dedupe_key, occurred_at)
         VALUES ('alert.raised', 1, '[]'::jsonb, 'alert.raised:array', now())`,
      ),
    /outbox_events_payload_object/,
  );
  await assert.rejects(
    () =>
      pool.query(
        `INSERT INTO outbox_events (type, version, status, dedupe_key, occurred_at)
         VALUES ('alert.raised', 1, 'sent', 'alert.raised:sent-without-date', now())`,
      ),
    /outbox_events_sent_pair/,
  );
  await assert.rejects(
    () =>
      pool.query(
        `INSERT INTO outbox_events (type, version, status, dedupe_key, occurred_at)
         VALUES ('alert.raised', 1, 'unknown', 'alert.raised:bad-status', now())`,
      ),
    /outbox_events_status_valid/,
  );
  await assert.rejects(
    () =>
      pool.query(
        `INSERT INTO outbox_events (type, version, attempts, dedupe_key, occurred_at)
         VALUES ('alert.raised', 1, -1, 'alert.raised:bad-attempts', now())`,
      ),
    /outbox_events_attempts_nonnegative/,
  );
  await assert.rejects(
    () =>
      pool.query(
        `INSERT INTO outbox_events (type, version, last_error, dedupe_key, occurred_at)
         VALUES ('alert.raised', 1, '   ', 'alert.raised:blank-error', now())`,
      ),
    /outbox_events_last_error_not_blank/,
  );
  await assert.rejects(
    () =>
      pool.query(
        `INSERT INTO outbox_events (type, version, dedupe_key, occurred_at)
         VALUES ('alert.raised', 1, $1, now())`,
        ['x'.repeat(256)],
      ),
    /outbox_events_dedupe_key_length/,
  );

  // failed и dead — допустимые состояния для worker'а T-03.
  const statuses = await pool.query(
    `INSERT INTO outbox_events (type, version, status, dedupe_key, occurred_at)
     VALUES ('alert.raised', 1, 'failed', 'alert.raised:failed', now()),
            ('alert.raised', 1, 'dead', 'alert.raised:dead', now())
     RETURNING status`,
  );
  assert.deepEqual(statuses.rows.map((row) => row.status).sort(), ['dead', 'failed']);
});

test('создание заявки пишет событие в той же транзакции и без ПДн', async () => {
  await resetAndMigrate(pool);
  const request = await createNew();

  const { rows } = await pool.query(
    `SELECT type, version, payload, status, dedupe_key, occurred_at
       FROM outbox_events`,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, 'request.created');
  assert.equal(rows[0].version, 1);
  assert.equal(rows[0].status, 'pending');
  assert.equal(rows[0].dedupe_key, `request.created:${request.id}`);
  assert.equal(rows[0].occurred_at.toISOString(), CREATED_AT.toISOString());
  assert.deepEqual(rows[0].payload, {
    requestId: request.id,
    status: 'new',
    source: 'site',
    formType: 'booking',
    serviceId: request.serviceId,
    resourceId: request.resourceId,
  });

  // Контакты, имя и комментарий остаются в заявке; в payload их нет.
  const payloadText = JSON.stringify(rows[0].payload);
  for (const forbidden of ['Анна', '540-38-88', 'Хотим впервые']) {
    assert.ok(!payloadText.includes(forbidden), `payload не должен содержать ${forbidden}`);
  }

  // Метрики видят созданное событие.
  const stats = await getOutboxStats(pool);
  assert.deepEqual(stats, {
    total: 1,
    byType: [{ type: 'request.created', events: 1 }],
    byStatus: [{ status: 'pending', events: 1 }],
    from: null,
    to: null,
  });
});

test('getOutboxStats фильтрует [from, to) и проверяет период', async () => {
  await resetAndMigrate(pool);

  await pool.query(
    `INSERT INTO outbox_events
       (type, version, status, dedupe_key, occurred_at, created_at)
     VALUES
       ('alert.raised', 1, 'pending', 'alert.raised:left',  $1::timestamptz, $1::timestamptz),
       ('alert.raised', 1, 'dead',    'alert.raised:right', $2::timestamptz, $2::timestamptz)`,
    ['2026-12-02T09:00:00Z', '2026-12-02T10:00:00Z'],
  );

  const stats = await getOutboxStats(pool, {
    from: new Date('2026-12-02T09:00:00Z'),
    to: new Date('2026-12-02T10:00:00Z'),
  });
  assert.deepEqual(stats, {
    total: 1,
    byType: [{ type: 'alert.raised', events: 1 }],
    byStatus: [{ status: 'pending', events: 1 }],
    from: '2026-12-02T09:00:00.000Z',
    to: '2026-12-02T10:00:00.000Z',
  });

  await assert.rejects(
    () => getOutboxStats(pool, { from: 'not-a-date' }),
    /from должен быть Date или ISO-датой/,
  );
  await assert.rejects(
    () =>
      getOutboxStats(pool, {
        from: new Date('2026-12-02T10:00:00Z'),
        to: new Date('2026-12-02T09:00:00Z'),
      }),
    /from должен быть раньше to/,
  );
  await assert.rejects(() => getOutboxStats(null), /нужен пул или клиент PostgreSQL/);
});

test('повторная заявка не создаёт второе событие', async () => {
  await resetAndMigrate(pool);
  const request = await createNew();

  const { request: repeated, created } = await createRequest(requestValue(), {
    pool,
    idempotencyKey: 'outbox-seed',
    now: new Date(CREATED_AT.getTime() + 1000),
  });
  assert.equal(created, false);
  assert.equal(repeated.id, request.id);
  assert.equal(await count('outbox_events'), 1);
});

test('переход статуса создаёт одно событие на версию', async () => {
  await resetAndMigrate(pool);
  const request = await createNew();

  const result = await transitionRequest(request.id, 'pending', {
    pool,
    actor: 'admin-1',
    source: 'admin_ui',
    expectedVersion: request.version,
    now: ACTION_AT,
  });

  const changed = await pool.query(
    `SELECT type, payload, dedupe_key, occurred_at
       FROM outbox_events
      WHERE type = 'request.status_changed'`,
  );
  assert.equal(changed.rowCount, 1);
  assert.deepEqual(changed.rows[0].payload, {
    requestId: request.id,
    from: 'new',
    to: 'pending',
    version: result.request.version,
  });
  assert.equal(
    changed.rows[0].dedupe_key,
    `request.status_changed:${request.id}:${result.request.version}`,
  );
  assert.equal(changed.rows[0].occurred_at.toISOString(), ACTION_AT.toISOString());
  assert.equal(await count('outbox_events'), 2);
});

test('no-op перехода не создаёт событие и не двигает версию', async () => {
  await resetAndMigrate(pool);
  const request = await createNew();
  const first = await transitionRequest(request.id, 'pending', {
    pool,
    actor: 'admin-1',
    source: 'admin_ui',
    expectedVersion: request.version,
    now: ACTION_AT,
  });
  const before = await count('outbox_events');

  const repeated = await transitionRequest(request.id, 'pending', {
    pool,
    actor: 'admin-1',
    source: 'admin_ui',
    expectedVersion: first.request.version,
    now: new Date(ACTION_AT.getTime() + 1000),
  });
  assert.equal(repeated.changed, false);
  assert.equal(repeated.request.version, first.request.version);
  assert.equal(await count('outbox_events'), before);
});

test('enqueueOutbox дедуплицирует событие по dedupe_key', async () => {
  await resetAndMigrate(pool);

  const [first, second] = await withTransaction(pool, async (client) => [
    await enqueueOutbox(client, sampleEvent()),
    await enqueueOutbox(client, sampleEvent()),
  ]);

  assert.equal(first.dedupeKey, `request.created:${REQUEST_ID}`);
  assert.equal(first.payload.status, 'new');
  assert.equal(second, null);
  assert.equal(await count('outbox_events'), 1);
});

test('изменение заявки, аудит и outbox откатываются вместе', async () => {
  await resetAndMigrate(pool);

  await assert.rejects(
    () =>
      withTransaction(pool, async (client) => {
        const request = await insertRequest(client, {
          source: 'site',
          formType: 'booking',
          clientName: 'Анна',
          contactType: 'phone',
          contactValue: '+7 (908) 540-38-88',
          comment: null,
          payload: {},
          consentVersion: CURRENT_CONSENT_VERSION,
          serviceId: null,
          resourceId: null,
          desiredStartAt: null,
          people: 1,
          address: null,
          priceSnapshot: null,
          dedupeHint: null,
          createdAt: CREATED_AT,
        });
        await insertStatusHistory(client, {
          requestId: request.id,
          actor: 'client',
          source: 'site',
        });
        await enqueueOutbox(client, {
          ...sampleEvent(),
          dedupeKey: `request.created:${request.id}`,
          payload: { ...sampleEvent().payload, requestId: request.id },
        });
        await appendAudit(client, {
          source: 'system',
          action: 'test.rollback',
          entityType: 'service',
        });
        throw new Error('boom');
      }),
    /boom/,
  );

  assert.equal(await count('requests'), 0, 'заявка откатилась');
  assert.equal(await count('request_status_history'), 0, 'история откатилась');
  assert.equal(await count('outbox_events'), 0, 'событие откатилось');
  assert.equal(await count('audit_events'), 0, 'аудит откатился');
});
