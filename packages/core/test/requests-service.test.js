// Integration-проверки сервиса заявок (US-02/T-03): транзакция, история,
// идемпотентность, гонка, подсказка дубля, отключённая услуга и откат.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { withTransaction } from '../src/db/pool.js';
import {
  REQUEST_ERROR,
  RequestContractError,
  normalizeRequest,
} from '../src/domain/request-contract.js';
import {
  DEDUPE_HINT_POSSIBLE,
  RequestServiceError,
  createRequest,
  hashRequest,
} from '../src/services/requests.js';
import { createTestPool, resetAndMigrate } from './helpers/db.js';

const pool = createTestPool();
const NOW = new Date('2026-12-02T09:00:00Z');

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

function requestValue(overrides = {}, options = {}) {
  const normalized = normalizeRequest(
    { ...RAW, ...overrides },
    { now: NOW, source: 'site', ...options },
  );
  assert.equal(normalized.ok, true, `нормализация не прошла: ${normalized.code}`);
  return normalized.value;
}

async function count(table) {
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${table}`);
  return rows[0].n;
}

// Пул, который падает на указанном INSERT: проверяем откат всей транзакции
// без тестовых хуков в production-коде.
function poolFailingAt(marker) {
  return {
    async connect() {
      const client = await pool.connect();
      return {
        release: () => client.release(),
        query(text, params) {
          if (typeof text === 'string' && text.includes(marker)) {
            const error = new Error('Connection terminated unexpectedly');
            error.code = '08006';
            return Promise.reject(error);
          }
          return client.query(text, params);
        },
      };
    },
  };
}

async function seedService({
  slug = 'pottery',
  title = 'Гончарный круг',
  active = true,
  resourceName = 'Мастерская',
} = {}) {
  return withTransaction(pool, async (client) => {
    const resource = await client.query(
      'INSERT INTO resources (name) VALUES ($1) RETURNING id',
      [resourceName],
    );
    const service = await client.query(
      `INSERT INTO services (slug, title, kind, duration_min, capacity_max, active)
       VALUES ($1, $2, 'workshop', 120, 8, $3) RETURNING id`,
      [slug, title, active],
    );
    await client.query(
      'INSERT INTO service_resources (service_id, resource_id) VALUES ($1, $2)',
      [service.rows[0].id, resource.rows[0].id],
    );
    return { serviceId: service.rows[0].id, resourceId: resource.rows[0].id };
  });
}

// Промежуточный слой перед клиентом: позволяет детерминированно выстроить
// гонку (оба SELECT до вставки ключа, DELETE после COMMIT победителя) вместо
// надежды на планировщик.
function instrumentedPool(realPool, beforeQuery) {
  return {
    query: (...args) => realPool.query(...args),
    async connect() {
      const client = await realPool.connect();
      return {
        release: () => client.release(),
        async query(text, params) {
          await beforeQuery(text, params);
          return client.query(text, params);
        },
      };
    },
  };
}

test('создание: заявка new, история, ключ и аудит без ПДн в одной транзакции', async () => {
  await resetAndMigrate(pool);

  const input = requestValue();
  const result = await createRequest(input, {
    pool,
    idempotencyKey: 'site-key-1',
    now: NOW,
  });

  assert.equal(result.created, true);
  assert.equal(result.request.status, 'new');
  assert.equal(result.request.source, 'site');
  assert.equal(result.request.formType, 'booking');
  assert.equal(result.request.clientName, 'Анна');
  assert.equal(result.request.serviceId, null, 'без сида услуга остаётся неразрешённой');
  assert.equal(result.request.desiredStartAt, '2026-12-05T08:00:00.000Z');
  assert.ok(Number(result.request.number) > 0);
  assert.equal(await count('requests'), 1);
  assert.equal(await count('request_status_history'), 1);
  assert.equal(await count('idempotency_keys'), 1);

  const history = await pool.query('SELECT * FROM request_status_history');
  assert.equal(history.rows[0].request_id, result.request.id);
  assert.equal(history.rows[0].from_status, null);
  assert.equal(history.rows[0].to_status, 'new');
  assert.equal(history.rows[0].actor, 'client');
  assert.equal(history.rows[0].source, 'site');

  const key = await pool.query('SELECT * FROM idempotency_keys');
  assert.equal(key.rows[0].scope, 'requests.create');
  assert.equal(key.rows[0].key, 'site-key-1');
  assert.equal(key.rows[0].request_id, result.request.id);
  assert.equal(key.rows[0].request_hash.length, 64);

  const audit = await pool.query('SELECT * FROM audit_events');
  assert.equal(audit.rowCount, 1);
  assert.equal(audit.rows[0].action, 'request.create');
  assert.equal(audit.rows[0].entity_type, 'request');
  assert.equal(audit.rows[0].entity_id, result.request.id);
  assert.equal(audit.rows[0].source, 'system');
  assert.equal(audit.rows[0].actor, 'client');
  assert.equal(audit.rows[0].after.id, result.request.id);
  assert.equal(audit.rows[0].after.source, 'site');
  assert.equal(audit.rows[0].after.consentVersion, result.request.consentVersion);
  const auditText = JSON.stringify(audit.rows[0].after);
  for (const field of ['clientName', 'contactType', 'contactValue', 'comment', 'payload']) {
    assert.equal(field in audit.rows[0].after, false, `${field} не дублируется в аудит`);
  }
  assert.ok(!auditText.includes('Анна'), 'имя не дублируется в аудит');
  assert.ok(
    !auditText.replace(/\D/g, '').includes('9085403888'),
    'телефон не дублируется в аудит даже с разделителями',
  );
  assert.ok(!auditText.includes('Хотим'), 'комментарий не дублируется в аудит');
});

test('повтор с тем же ключом возвращает исходную заявку без второй истории', async () => {
  await resetAndMigrate(pool);
  const input = requestValue();

  const first = await createRequest(input, { pool, idempotencyKey: 'same-key', now: NOW });
  const second = await createRequest(input, { pool, idempotencyKey: 'same-key', now: NOW });

  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.request.id, first.request.id);
  assert.equal(await count('requests'), 1);
  assert.equal(await count('request_status_history'), 1);
  assert.equal(await count('idempotency_keys'), 1);
  assert.equal(await count('audit_events'), 1);
});

test('ключ, созданный до выката со старым хешем, не даёт 409', async () => {
  await resetAndMigrate(pool);
  const input = requestValue();

  const first = await createRequest(input, { pool, idempotencyKey: 'legacy-key', now: NOW });
  // Формат до US-24/T-01 включал версию согласия.
  await pool.query('UPDATE idempotency_keys SET request_hash = $1 WHERE key = $2', [
    hashRequest(input, { consentVersion: first.request.consentVersion }),
    'legacy-key',
  ]);

  const second = await createRequest(input, { pool, idempotencyKey: 'legacy-key', now: NOW });
  assert.equal(second.created, false);
  assert.equal(second.request.id, first.request.id);
  assert.equal(await count('requests'), 1);
});

test('тот же ключ с другими данными — конфликт идемпотентности', async () => {
  await resetAndMigrate(pool);

  await createRequest(requestValue(), { pool, idempotencyKey: 'reused-key', now: NOW });

  await assert.rejects(
    () =>
      createRequest(requestValue({ name: 'Мария' }), {
        pool,
        idempotencyKey: 'reused-key',
        now: NOW,
      }),
    (error) =>
      error instanceof RequestServiceError &&
      error.code === 'idempotency_conflict' &&
      error.status === 409,
  );
  assert.equal(await count('requests'), 1);
});

test('гонка двух запросов с одним ключом даёт одну заявку', async () => {
  await resetAndMigrate(pool);
  const input = requestValue();

  // Оба запроса обязаны прочитать ключ до того, как любой вставит его:
  // так гарантированно проверяется recovery-ветка после unique violation.
  let selected = 0;
  let releaseBarrier;
  const barrier = new Promise((resolve) => {
    releaseBarrier = resolve;
  });
  const waitForBothSelects = async (text) => {
    if (!text.includes('FROM idempotency_keys k')) return;
    selected += 1;
    if (selected === 2) releaseBarrier();
    await barrier;
  };
  const pools = [
    instrumentedPool(pool, waitForBothSelects),
    instrumentedPool(pool, waitForBothSelects),
  ];

  const [first, second] = await Promise.all([
    createRequest(input, { pool: pools[0], idempotencyKey: 'race-key', now: NOW }),
    createRequest(input, { pool: pools[1], idempotencyKey: 'race-key', now: NOW }),
  ]);

  assert.deepEqual([first.created, second.created].sort(), [false, true]);
  assert.equal(first.request.id, second.request.id);
  assert.equal(await count('requests'), 1);
  assert.equal(await count('request_status_history'), 1);
  assert.equal(await count('idempotency_keys'), 1);
  assert.equal(await count('audit_events'), 1);
});

test('поздний DELETE истёкшего ключа не удаляет живой ключ победителя', async () => {
  await resetAndMigrate(pool);
  const input = requestValue();
  const seedNow = new Date(NOW.getTime() - 3 * 24 * 60 * 60 * 1000);

  // Исходная заявка с ключом, который к NOW уже истёк.
  await createRequest(input, { pool, idempotencyKey: 'expired-race', now: seedNow });

  let notifySecondSelected;
  const secondSelected = new Promise((resolve) => {
    notifySecondSelected = resolve;
  });
  let notifyFirstCommitted;
  const firstCommitted = new Promise((resolve) => {
    notifyFirstCommitted = resolve;
  });

  const firstPool = instrumentedPool(pool, async (text) => {
    if (text.includes('FROM idempotency_keys k')) await secondSelected;
  });
  const secondPool = instrumentedPool(pool, async (text) => {
    if (text.includes('FROM idempotency_keys k')) notifySecondSelected();
    if (text.startsWith('DELETE FROM idempotency_keys')) await firstCommitted;
  });

  const firstPromise = createRequest(input, {
    pool: firstPool,
    idempotencyKey: 'expired-race',
    now: NOW,
  }).then((result) => {
    notifyFirstCommitted();
    return result;
  });
  const secondPromise = createRequest(input, {
    pool: secondPool,
    idempotencyKey: 'expired-race',
    now: NOW,
  });

  const [first, second] = await Promise.all([firstPromise, secondPromise]);

  assert.deepEqual([first.created, second.created].sort(), [false, true]);
  assert.equal(first.request.id, second.request.id);
  assert.equal(await count('requests'), 2, 'истёкшая и новая заявки');
  assert.equal(await count('request_status_history'), 2);
  assert.equal(await count('audit_events'), 2);

  const key = await pool.query('SELECT * FROM idempotency_keys');
  assert.equal(key.rowCount, 1, 'ключ победителя не удалён');
  assert.equal(key.rows[0].request_id, first.request.id);
  assert.equal(key.rows[0].expires_at > NOW, true);
});

test('истёкший ключ освобождает пару, но не удаляет прежнюю заявку', async () => {
  await resetAndMigrate(pool);
  const input = requestValue();
  const later = new Date(NOW.getTime() + 25 * 60 * 60 * 1000);

  const first = await createRequest(input, { pool, idempotencyKey: 'ttl-key', now: NOW });
  const second = await createRequest(input, { pool, idempotencyKey: 'ttl-key', now: later });

  assert.equal(second.created, true);
  assert.notEqual(second.request.id, first.request.id);
  assert.equal(await count('requests'), 2);
  assert.equal(await count('request_status_history'), 2);
  const key = await pool.query('SELECT * FROM idempotency_keys');
  assert.equal(key.rowCount, 1);
  assert.equal(key.rows[0].request_id, second.request.id);
});

test('подсказка дубля ставится по контакту, услуге и времени, но не блокирует', async () => {
  await resetAndMigrate(pool);

  const first = await createRequest(requestValue(), {
    pool,
    idempotencyKey: 'dedupe-1',
    now: NOW,
  });
  const second = await createRequest(requestValue(), {
    pool,
    idempotencyKey: 'dedupe-2',
    now: NOW,
  });
  const otherTime = await createRequest(requestValue({ date: '2026-12-06T12:00' }), {
    pool,
    idempotencyKey: 'dedupe-3',
    now: NOW,
  });

  assert.equal(second.created, true);
  assert.equal(second.request.dedupeHint, DEDUPE_HINT_POSSIBLE);
  assert.equal(first.request.dedupeHint, null);
  assert.equal(otherTime.request.dedupeHint, null);
  assert.equal(await count('requests'), 3);
});

test('лид без даты и услуги сохраняется как new', async () => {
  await resetAndMigrate(pool);

  const result = await createRequest(requestValue({ workshop: '', date: '' }), {
    pool,
    idempotencyKey: 'lead-key',
    now: NOW,
  });

  assert.equal(result.created, true);
  assert.equal(result.request.status, 'new');
  assert.equal(result.request.serviceId, null);
  assert.equal(result.request.resourceId, null);
  assert.equal(result.request.desiredStartAt, null);
});

test('услуга и ресурс разрешаются по slug/названию из справочника', async () => {
  await resetAndMigrate(pool);
  const seeded = await seedService();
  const resource = await pool.query(
    'INSERT INTO resources (name) VALUES ($1) RETURNING id',
    ['Другой зал'],
  );

  const input = requestValue({ workshop: 'Гончарный круг' });
  const result = await createRequest({ ...input, resourceRef: 'Другой зал' }, {
    pool,
    idempotencyKey: 'catalog-key',
    now: NOW,
  });

  assert.equal(result.request.serviceId, seeded.serviceId);
  assert.equal(result.request.resourceId, resource.rows[0].id);
});

test('явно отключённая услуга отклоняется с service_unavailable', async () => {
  await resetAndMigrate(pool);
  await seedService({ slug: 'closed-workshop', title: 'Закрытый мастер-класс', active: false });

  const input = requestValue({ workshop: 'Закрытый мастер-класс' });

  await assert.rejects(
    () => createRequest(input, { pool, idempotencyKey: 'closed-key', now: NOW }),
    (error) =>
      error instanceof RequestContractError && error.code === REQUEST_ERROR.SERVICE_UNAVAILABLE,
  );
  assert.equal(await count('requests'), 0);
});

test('ошибка внутри транзакции откатывает заявку, историю, ключ, аудит и outbox', async () => {
  // Сбой на аудите проверяет откат до outbox, сбой на outbox — откат уже
  // записанных заявки, истории, ключа и аудита.
  for (const [marker, label] of [
    ['INSERT INTO audit_events', 'audit'],
    ['INSERT INTO outbox_events', 'outbox'],
  ]) {
    await resetAndMigrate(pool);

    await assert.rejects(
      () =>
        createRequest(requestValue(), {
          pool: poolFailingAt(marker),
          idempotencyKey: `rollback-${label}`,
          now: NOW,
        }),
      (error) => error.code === 'DB_UNAVAILABLE',
    );
    assert.equal(await count('requests'), 0, `заявка откатилась при сбое на ${label}`);
    assert.equal(
      await count('request_status_history'),
      0,
      `история откатилась при сбое на ${label}`,
    );
    assert.equal(
      await count('idempotency_keys'),
      0,
      `ключ откатился при сбое на ${label}`,
    );
    assert.equal(await count('audit_events'), 0, `аудит откатился при сбое на ${label}`);
    assert.equal(
      await count('outbox_events'),
      0,
      `событие откатилось при сбое на ${label}`,
    );
  }
});

test('без Idempotency-Key сервис не ходит в БД', async () => {
  await resetAndMigrate(pool);

  await assert.rejects(
    () => createRequest(requestValue(), { pool, idempotencyKey: '' }),
    (error) =>
      error instanceof RequestServiceError &&
      error.code === 'idempotency_key_required' &&
      error.status === 400,
  );
  assert.equal(await count('requests'), 0);
});
