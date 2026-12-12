// Integration-проверки поиска заявок и метрик очереди (US-02/T-06):
// каждый фильтр, комбинации, пагинация, пусто, признаки списка, ПДн.
// Запуск: npm run test:db.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { getRequestWriteErrors } from '../src/db/requests.js';
import { normalizeRequest } from '../src/domain/request-contract.js';
import { REQUEST_SEARCH_ERROR, RequestSearchError } from '../src/domain/request-search.js';
import { collectMetrics } from '../src/services/metrics.js';
import {
  createRequest,
  transitionRequest,
} from '../src/services/requests.js';
import { getRequestQueueStats, searchRequests } from '../src/services/request-search.js';
import { createTestPool, resetAndMigrate } from './helpers/db.js';
import { SEEDED_CONSENT_VERSION } from './helpers/consent.js';

const pool = createTestPool();
const NOW = new Date('2026-12-02T09:00:00Z');

after(async () => {
  await pool.end();
});

// Прямой INSERT для детерминированных created_at/статусов: сервис создания
// проверяется отдельно, поиску нужны управляемые данные.
async function seedRequest(overrides = {}) {
  const fields = {
    source: 'site',
    form_type: 'booking',
    status: 'new',
    client_name: 'Анна',
    contact_type: 'phone',
    contact_value: '+7 (908) 540-38-88',
    comment: 'Хотим впервые',
    payload: JSON.stringify({ phone: '89085403888' }),
    consent_version: SEEDED_CONSENT_VERSION,
    desired_start_at: null,
    people: 2,
    dedupe_hint: null,
    created_at: NOW,
    ...overrides,
  };
  const { rows } = await pool.query(
    `INSERT INTO requests (
       source, form_type, status, client_name, contact_type, contact_value,
       comment, payload, consent_version, desired_start_at, people,
       dedupe_hint, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13)
     RETURNING id, number`,
    [
      fields.source, fields.form_type, fields.status, fields.client_name,
      fields.contact_type, fields.contact_value, fields.comment, fields.payload,
      fields.consent_version, fields.desired_start_at, fields.people,
      fields.dedupe_hint, fields.created_at,
    ],
  );
  return rows[0];
}

async function numbersOf(result) {
  return result.items.map((item) => item.number);
}

test('поиск по номеру: точное совпадение, UUID не принимается', async () => {
  await resetAndMigrate(pool);
  const first = await seedRequest();
  await seedRequest({ client_name: 'Мария' });

  const result = await searchRequests({ number: first.number }, { pool });
  assert.equal(result.total, 1);
  assert.deepEqual(await numbersOf(result), [first.number]);
  assert.equal(result.items[0].clientName, 'Анна');

  await assert.rejects(
    searchRequests({ number: first.id }, { pool }),
    (error) => error instanceof RequestSearchError
      && error.code === REQUEST_SEARCH_ERROR.NUMBER_INVALID,
  );
});

test('поиск по имени: подстрока без учёта регистра', async () => {
  await resetAndMigrate(pool);
  await seedRequest({ client_name: 'Анна' });
  await seedRequest({ client_name: 'Мария' });
  await seedRequest({ client_name: 'Иоанна' });

  const result = await searchRequests({ name: 'анн' }, { pool });
  assert.equal(result.total, 2);
  assert.deepEqual(
    result.items.map((item) => item.clientName).sort(),
    ['Анна', 'Иоанна'],
  );
});

test('поиск по телефону: сырой ввод нормализуется до хранимого значения', async () => {
  await resetAndMigrate(pool);
  const target = await seedRequest();
  await seedRequest({ contact_value: '+7 (900) 000-00-00' });

  for (const contact of ['89085403888', '+7 (908) 540-38-88', '79085403888']) {
    const result = await searchRequests({ contact }, { pool });
    assert.equal(result.total, 1, contact);
    assert.deepEqual(await numbersOf(result), [target.number]);
  }
  const miss = await searchRequests({ contact: '89012345678' }, { pool });
  assert.equal(miss.total, 0);
});

test('поиск по e-mail: регистр не важен, часть адреса — подстрочно', async () => {
  await resetAndMigrate(pool);
  const target = await seedRequest({
    contact_type: 'email',
    contact_value: 'anna@example.com',
  });
  await seedRequest({ contact_type: 'email', contact_value: 'maria@example.com' });

  const exact = await searchRequests({ contact: 'Anna@Example.COM' }, { pool });
  assert.deepEqual(await numbersOf(exact), [target.number]);

  const partial = await searchRequests({ contact: 'anna@' }, { pool });
  assert.deepEqual(await numbersOf(partial), [target.number]);

  const domain = await searchRequests({ contact: 'example.com' }, { pool });
  assert.equal(domain.total, 2);
});

test('поиск по части телефона: подстрока хранимого номера', async () => {
  await resetAndMigrate(pool);
  const target = await seedRequest();
  await seedRequest({ contact_value: '+7 (900) 000-00-00' });

  const result = await searchRequests({ contact: '540-38' }, { pool });
  assert.deepEqual(await numbersOf(result), [target.number]);
  assert.equal((await searchRequests({ contact: '999-99' }, { pool })).total, 0);
});

test('фильтры статуса, типа и источника комбинируются', async () => {
  await resetAndMigrate(pool);
  const target = await seedRequest({ status: 'conflict', form_type: 'event', source: 'admin' });
  await seedRequest({ status: 'new' });
  await seedRequest({ status: 'conflict', form_type: 'booking' });
  await seedRequest({ status: 'conflict', form_type: 'event', source: 'site' });

  const byStatus = await searchRequests({ statuses: ['conflict'] }, { pool });
  assert.equal(byStatus.total, 3);

  const combined = await searchRequests(
    { statuses: ['conflict', 'new'], formType: 'event', source: 'admin' },
    { pool },
  );
  assert.deepEqual(await numbersOf(combined), [target.number]);
});

test('диапазон создания: полуоткрытый [from, to), границы включаются верно', async () => {
  await resetAndMigrate(pool);
  const atFrom = await seedRequest({ created_at: new Date('2026-12-01T00:00:00Z') });
  const inside = await seedRequest({ created_at: new Date('2026-12-01T12:00:00Z') });
  await seedRequest({ created_at: new Date('2026-12-02T00:00:00Z') }); // ровно to — вне
  await seedRequest({ created_at: new Date('2026-11-30T23:59:59Z') });

  const result = await searchRequests(
    { createdFrom: '2026-12-01T00:00:00Z', createdTo: '2026-12-02T00:00:00Z' },
    { pool },
  );
  assert.equal(result.total, 2);
  assert.deepEqual((await numbersOf(result)).sort(), [atFrom.number, inside.number].sort());
});

test('диапазон желаемого старта и комбинация с датой создания', async () => {
  await resetAndMigrate(pool);
  const target = await seedRequest({
    desired_start_at: new Date('2026-12-05T12:00:00Z'),
    created_at: new Date('2026-12-01T10:00:00Z'),
  });
  await seedRequest({ desired_start_at: new Date('2026-12-06T12:00:00Z') });
  await seedRequest({ desired_start_at: null });

  const result = await searchRequests(
    {
      desiredFrom: '2026-12-05T00:00:00Z',
      desiredTo: '2026-12-06T00:00:00Z',
      createdFrom: '2026-12-01T00:00:00Z',
    },
    { pool },
  );
  assert.deepEqual(await numbersOf(result), [target.number]);
});

test('пагинация: стабильная сортировка, страницы не теряют и не дублируют строки', async () => {
  await resetAndMigrate(pool);
  // Одинаковый created_at у всех: порядок решает tie-breaker по id.
  const seeded = [];
  for (let i = 0; i < 5; i += 1) seeded.push(await seedRequest());
  const expectedOrder = [...seeded]
    .sort((left, right) => (left.id < right.id ? 1 : -1))
    .map((row) => row.number);

  const page1 = await searchRequests({ limit: 2, offset: 0 }, { pool });
  const page2 = await searchRequests({ limit: 2, offset: 2 }, { pool });
  const page3 = await searchRequests({ limit: 2, offset: 4 }, { pool });
  assert.equal(page1.total, 5);
  assert.deepEqual(
    [...(await numbersOf(page1)), ...(await numbersOf(page2)), ...(await numbersOf(page3))],
    expectedOrder,
  );
  assert.equal(page3.items.length, 1);

  const beyond = await searchRequests({ limit: 2, offset: 6 }, { pool });
  assert.deepEqual(beyond.items, []);
  assert.equal(beyond.total, 5);
});

test('сортировка по умолчанию: новые сверху, пустой запрос отдаёт страницу', async () => {
  await resetAndMigrate(pool);
  const older = await seedRequest({ created_at: new Date('2026-12-01T09:00:00Z') });
  const newer = await seedRequest({ created_at: new Date('2026-12-02T09:00:00Z') });

  const result = await searchRequests({}, { pool });
  assert.deepEqual(await numbersOf(result), [newer.number, older.number]);
  assert.equal(result.limit, 20);
  assert.equal(result.offset, 0);
});

test('пусто: несуществующее имя и будущий диапазон', async () => {
  await resetAndMigrate(pool);
  await seedRequest();

  const byName = await searchRequests({ name: 'Никого' }, { pool });
  assert.deepEqual(byName.items, []);
  assert.equal(byName.total, 0);

  const byDate = await searchRequests({ createdFrom: '2027-01-01T00:00:00Z' }, { pool });
  assert.equal(byDate.total, 0);
});

test('контрактные ошибки поиска доходят до вызывающего слоя', async () => {
  await resetAndMigrate(pool);
  await assert.rejects(
    searchRequests({ limit: 1000 }, { pool }),
    (error) => error instanceof RequestSearchError
      && error.code === REQUEST_SEARCH_ERROR.LIMIT_INVALID,
  );
  await assert.rejects(
    searchRequests({ offset: 10_000 }, { pool }),
    (error) => error instanceof RequestSearchError
      && error.code === REQUEST_SEARCH_ERROR.DEPTH_EXCEEDED,
  );
  await assert.rejects(
    searchRequests({ statuses: ['unknown'] }, { pool }),
    (error) => error instanceof RequestSearchError
      && error.code === REQUEST_SEARCH_ERROR.STATUS_INVALID,
  );
});

test('признаки списка: дубль от создания, «без ответа» гасится переходом админа', async () => {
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
      date: '2026-12-05T12:00',
      comment: 'Хотим впервые',
      personalDataConsent: 'Да',
    },
    { now: NOW, source: 'site' },
  );
  assert.equal(normalized.ok, true);
  const first = await createRequest(normalized.value, { pool, idempotencyKey: 'search-1', now: NOW });
  const second = await createRequest(normalized.value, { pool, idempotencyKey: 'search-2', now: NOW });
  assert.equal(second.created, true);

  const before = await searchRequests({ contact: '89085403888' }, { pool });
  assert.equal(before.total, 2);
  const byId = new Map(before.items.map((item) => [item.id, item]));
  assert.equal(byId.get(first.request.id).possibleDuplicate, false);
  assert.equal(byId.get(second.request.id).possibleDuplicate, true);
  assert.equal(byId.get(first.request.id).noResponse, true);

  await transitionRequest(first.request.id, 'pending', {
    pool,
    actor: 'admin-1',
    source: 'admin_ui',
    expectedVersion: first.request.version,
    now: NOW,
  });
  const after = await searchRequests({ contact: '89085403888' }, { pool });
  const updated = after.items.find((item) => item.id === first.request.id);
  assert.equal(updated.noResponse, false);
  assert.ok(updated.firstResponseAt);
  assert.equal(
    after.items.find((item) => item.id === second.request.id).noResponse,
    true,
  );
});

test('метрики очереди: статусы, дубли, возраст старейшей неразобранной', async () => {
  await resetAndMigrate(pool);
  await seedRequest({ created_at: new Date('2026-12-01T09:00:00Z') }); // new, 24ч
  await seedRequest({ status: 'conflict', created_at: new Date('2026-12-02T08:00:00Z') });
  await seedRequest({ status: 'pending', dedupe_hint: 'possible_duplicate' });
  await seedRequest({ status: 'confirmed' });
  await seedRequest({ status: 'declined' });

  const stats = await getRequestQueueStats(pool, { now: NOW });
  assert.equal(stats.total, 5);
  assert.equal(stats.duplicates, 1);
  assert.equal(stats.untriaged, 3);
  assert.equal(stats.oldestUntriagedAgeSec, 24 * 3600);
  assert.deepEqual(stats.statusCounts, [
    { status: 'confirmed', count: 1 },
    { status: 'conflict', count: 1 },
    { status: 'declined', count: 1 },
    { status: 'new', count: 1 },
    { status: 'pending', count: 1 },
  ]);

  // Пустая очередь: возраст null, счётчики нулевые.
  await resetAndMigrate(pool);
  const empty = await getRequestQueueStats(pool, { now: NOW });
  assert.deepEqual(empty, {
    statusCounts: [],
    total: 0,
    duplicates: 0,
    untriaged: 0,
    oldestUntriagedAgeSec: null,
  });
});

test('ПДн не покидают сервис: ни в DTO, ни в метриках', async () => {
  await resetAndMigrate(pool);
  await seedRequest({
    client_name: 'Анна',
    contact_value: '+7 (908) 540-38-88',
    comment: 'Хотим впервые',
    address: 'Энгельс, ул. Тельмана, 1',
  });

  const result = await searchRequests({}, { pool });
  const json = JSON.stringify(result);
  for (const secret of ['540-38-88', 'Хотим впервые', 'Тельмана', '89085403888']) {
    assert.equal(json.includes(secret), false, secret);
  }
  // Имя в списке допустимо (админский доступ), контакт — нет.
  assert.equal(result.items[0].clientName, 'Анна');

  const snapshot = await collectMetrics(pool, { now: NOW });
  const outputs = [JSON.stringify(snapshot), JSON.stringify(snapshot.requests)];
  for (const output of outputs) {
    for (const secret of ['Анна', '540-38-88', 'Хотим впервые', 'Тельмана']) {
      assert.equal(output.includes(secret), false, secret);
    }
  }
});

test('ошибки записи заявок считаются по техническому коду и видны в метриках', async () => {
  await resetAndMigrate(pool);
  const before = getRequestWriteErrors()
    .find((entry) => entry.code === 'DB_UNAVAILABLE')?.errors ?? 0;

  // Пул, падающий на INSERT заявки: транзакция откатывается, счётчик растёт.
  const failingPool = {
    async connect() {
      const client = await pool.connect();
      return {
        release: () => client.release(),
        query(text, params) {
          if (typeof text === 'string' && text.includes('INSERT INTO requests')) {
            const error = new Error('Connection terminated unexpectedly');
            error.code = '08006';
            return Promise.reject(error);
          }
          return client.query(text, params);
        },
      };
    },
  };
  const normalized = normalizeRequest(
    {
      formType: 'booking',
      _honey: '',
      name: 'Анна',
      contact: 'Телефон',
      phone: '+7 (908) 540-38-88',
      people: '2',
      date: '2026-12-05T12:00',
      personalDataConsent: 'Да',
    },
    { now: NOW, source: 'site' },
  );
  assert.equal(normalized.ok, true);
  await assert.rejects(
    createRequest(normalized.value, { pool: failingPool, idempotencyKey: 'search-fail', now: NOW }),
  );

  const after = getRequestWriteErrors()
    .find((entry) => entry.code === 'DB_UNAVAILABLE')?.errors ?? 0;
  assert.equal(after, before + 1);
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM requests');
  assert.equal(rows[0].n, 0);

  const snapshot = await collectMetrics(pool, { now: NOW });
  const entry = snapshot.requestWriteErrors.find((item) => item.code === 'DB_UNAVAILABLE');
  assert.ok(entry && entry.errors >= after);
});
