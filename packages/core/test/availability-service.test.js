// US-03/T-03: сервис доступности поверх реальной БД. Публичный/админский DTO,
// отключённая и архивная услуга, прошедшая дата, 404/422, разрешение resourceId,
// отсутствие записей в БД и ПДн в публичном JSON. Запуск: npm run test:db.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { withTransaction } from '../src/db/pool.js';
import {
  AvailabilityServiceError,
  AVAILABILITY_ERROR,
  getAvailability,
} from '../src/services/availability.js';
import { createTestPool, resetAndMigrate } from './helpers/db.js';
import { SEEDED_CONSENT_VERSION } from './helpers/consent.js';

const pool = createTestPool();

const RESOURCE_ID = '11111111-1111-1111-1111-111111111111';
const OTHER_RESOURCE_ID = '33333333-3333-3333-3333-333333333333';
const SERVICE_ID = '22222222-2222-2222-2222-222222222222';
const UNKNOWN_SERVICE_ID = '44444444-4444-4444-4444-444444444444';
const UNKNOWN_RESOURCE_ID = '55555555-5555-5555-5555-555555555555';
const REQUEST_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

// Вторник. Саратов (+4): локальный день — [14.12 20:00Z, 15.12 20:00Z).
const DATE = '2026-12-15';
const NOW = '2026-12-15T10:00:00+04:00';

after(async () => {
  await pool.end();
});

async function insertScene() {
  await withTransaction(pool, async (client) => {
    await client.query('INSERT INTO resources (id, name) VALUES ($1, $2)', [
      RESOURCE_ID,
      'Мастерская',
    ]);
    await client.query(
      `INSERT INTO services (id, slug, title, kind, duration_min, capacity_max)
       VALUES ($1, 'master-klass', 'Мастер-класс', 'workshop', 120, 8)`,
      [SERVICE_ID],
    );
    await client.query(
      'INSERT INTO service_resources (service_id, resource_id) VALUES ($1, $2)',
      [SERVICE_ID, RESOURCE_ID],
    );
    await client.query(
      `INSERT INTO working_hours (resource_id, day_of_week, opens_at, closes_at)
       VALUES ($1, 2, '11:00', '18:00')`,
      [RESOURCE_ID],
    );
  });
}

async function insertRequest(id = REQUEST_ID) {
  await pool.query(
    `INSERT INTO requests (
       id, source, form_type, client_name, contact_type, contact_value,
       comment, consent_version
     ) VALUES ($1, 'site', 'booking', 'Анна', 'phone', '+79085403888',
               'Позвонить после 18:00', $2)`,
    [id, SEEDED_CONSENT_VERSION],
  );
}

async function insertBooking({
  startsAt,
  endsAt,
  bufferBeforeMin = 0,
  bufferAfterMin = 0,
  people = 1,
  status = 'confirmed',
}) {
  const start = new Date(startsAt);
  const end = new Date(endsAt);
  const { rows } = await pool.query(
    `INSERT INTO bookings (
       request_id, resource_id, service_id, starts_at, ends_at,
       occupied_starts_at, occupied_ends_at, duration_min,
       buffer_before_min, buffer_after_min, people, status, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'admin')
     RETURNING *`,
    [
      REQUEST_ID,
      RESOURCE_ID,
      SERVICE_ID,
      start,
      end,
      new Date(start.getTime() - bufferBeforeMin * 60_000),
      new Date(end.getTime() + bufferAfterMin * 60_000),
      Math.round((end - start) / 60_000),
      bufferBeforeMin,
      bufferAfterMin,
      people,
      status,
    ],
  );
  return rows[0];
}

const publicQuery = { serviceId: SERVICE_ID, date: DATE, people: 2, resourceId: RESOURCE_ID };
const byStart = (list) => new Map(list.map((item) => [item.startsAt, item]));
const local = (hm) => `${DATE}T${hm}:00+04:00`;

test('публичный DTO: свободный день, точные ключи, без ПДн и ID', async () => {
  await resetAndMigrate(pool);
  await insertScene();
  await insertRequest();

  const pub = await getAvailability(publicQuery, { pool, now: NOW });

  assert.deepEqual(Object.keys(pub), ['date', 'serviceId', 'slots', 'alternatives']);
  assert.equal(pub.date, DATE);
  assert.equal(pub.serviceId, SERVICE_ID);
  assert.deepEqual(pub.alternatives, []);
  assert.equal(pub.slots.length, 15);
  for (const slot of pub.slots) {
    assert.deepEqual(Object.keys(slot), ['startsAt', 'status']);
    assert.equal(slot.status, 'free');
  }

  const json = JSON.stringify(pub);
  assert.ok(!json.includes(REQUEST_ID));
  assert.ok(!json.includes(RESOURCE_ID));
  for (const forbidden of [
    'request', 'booking', 'people', 'reason', 'conflict', 'resourceId',
    'overCapacity', 'capacity', 'Анна', '+79085403888', 'Позвонить',
  ]) {
    assert.ok(!json.toLowerCase().includes(forbidden.toLowerCase()), `нет "${forbidden}"`);
  }
});

test('админ видит причину и ссылку на заявку, клиент — только занятость', async () => {
  await resetAndMigrate(pool);
  await insertScene();
  await insertRequest();
  await insertBooking({
    startsAt: local('14:00'),
    endsAt: local('16:00'),
    bufferBeforeMin: 30,
    bufferAfterMin: 30,
    people: 4,
  });

  const admin = await getAvailability(publicQuery, { pool, audience: 'admin', now: NOW });
  assert.deepEqual(Object.keys(admin), [
    'date', 'serviceId', 'resourceId', 'people', 'reasons', 'slots', 'alternatives',
  ]);
  assert.equal(admin.resourceId, RESOURCE_ID);
  assert.equal(admin.people, 2);
  assert.deepEqual(admin.reasons, []);

  const adminMap = byStart(admin.slots);
  const overlap = adminMap.get(new Date(local('13:30')).toISOString());
  assert.deepEqual(overlap.reasons, ['overlap']);
  assert.deepEqual(overlap.conflicts, [{
    type: 'booking',
    reason: 'overlap',
    requestId: REQUEST_ID,
    serviceId: SERVICE_ID,
    startsAt: new Date(local('14:00')).toISOString(),
    endsAt: new Date(local('16:00')).toISOString(),
  }]);
  const buffer = adminMap.get(new Date(local('12:00')).toISOString());
  assert.deepEqual(buffer.reasons, ['buffer']);
  assert.equal(buffer.conflicts[0].requestId, REQUEST_ID);

  const pub = await getAvailability(publicQuery, { pool, now: NOW });
  const pubMap = byStart(pub.slots);
  assert.equal(pubMap.get(new Date(local('13:30')).toISOString()).status, 'busy');
  assert.equal(pubMap.get(new Date(local('11:00')).toISOString()).status, 'free');
  assert.equal(pubMap.get(new Date(local('17:00')).toISOString()).status, 'free');
  assert.ok(!JSON.stringify(pub).includes(REQUEST_ID));
});

test('один расчёт для аудиторий: free клиента = available админа без сверхлимитных', async () => {
  await resetAndMigrate(pool);
  await insertScene();
  await insertRequest();
  await insertBooking({ startsAt: local('14:00'), endsAt: local('16:00'), bufferBeforeMin: 30, bufferAfterMin: 30 });

  const pub = await getAvailability(publicQuery, { pool, now: NOW });
  const admin = await getAvailability(publicQuery, { pool, audience: 'admin', now: NOW });
  const publicFree = pub.slots.filter((slot) => slot.status === 'free').map((slot) => slot.startsAt);
  const adminFree = admin.slots
    .filter((slot) => slot.available && !slot.overCapacity)
    .map((slot) => slot.startsAt);
  assert.deepEqual(publicFree, adminFree);
});

test('блокировка на весь день: админ видит closed и ссылку, клиент — занято', async () => {
  await resetAndMigrate(pool);
  await insertScene();
  const { rows } = await pool.query(
    `INSERT INTO calendar_blocks (resource_id, starts_at, ends_at, kind, note, created_by)
     VALUES ($1, $2, $3, 'day_off', 'Санитарный день', 'owner-1') RETURNING id`,
    [RESOURCE_ID, local('00:00'), local('23:59')],
  );

  const admin = await getAvailability(publicQuery, { pool, audience: 'admin', now: NOW });
  for (const slot of admin.slots) {
    assert.deepEqual(slot.reasons, ['closed']);
    assert.equal(slot.conflicts[0].type, 'block');
    assert.equal(slot.conflicts[0].reason, 'closed');
    assert.equal(slot.conflicts[0].blockId, rows[0].id);
    assert.equal(slot.conflicts[0].kind, 'day_off');
  }
  const pub = await getAvailability(publicQuery, { pool, now: NOW });
  for (const slot of pub.slots) {
    assert.equal(slot.status, 'busy');
  }
  assert.ok(!JSON.stringify(pub).includes('Санитарный день'));
});

test('отключённая услуга: service_unavailable у админа, занято у клиента', async () => {
  await resetAndMigrate(pool);
  await insertScene();
  await pool.query('UPDATE services SET active = false WHERE id = $1', [SERVICE_ID]);

  const admin = await getAvailability(publicQuery, { pool, audience: 'admin', now: NOW });
  assert.equal(admin.slots.length, 15);
  for (const slot of admin.slots) {
    assert.equal(slot.available, false);
    assert.deepEqual(slot.reasons, ['service_unavailable']);
    assert.deepEqual(slot.conflicts, []);
  }
  const pub = await getAvailability(publicQuery, { pool, now: NOW });
  for (const slot of pub.slots) {
    assert.equal(slot.status, 'busy');
  }
  assert.ok(!JSON.stringify(pub).includes('service_unavailable'));
});

test('архивная услуга: service_unavailable, не 404', async () => {
  await resetAndMigrate(pool);
  await insertScene();
  // Constraint services_archived_inactive: архивная услуга обязана быть неактивной.
  await pool.query('UPDATE services SET archived_at = now(), active = false WHERE id = $1', [SERVICE_ID]);

  const admin = await getAvailability(publicQuery, { pool, audience: 'admin', now: NOW });
  for (const slot of admin.slots) {
    assert.deepEqual(slot.reasons, ['service_unavailable']);
  }
});

test('прошедшая дата: пустая выдача, причина past только у админа', async () => {
  await resetAndMigrate(pool);
  await insertScene();

  const pastQuery = { ...publicQuery, date: '2026-12-14' };
  const admin = await getAvailability(pastQuery, { pool, audience: 'admin', now: NOW });
  assert.deepEqual(admin.slots, []);
  assert.deepEqual(admin.reasons, ['past']);

  const pub = await getAvailability(pastQuery, { pool, now: NOW });
  assert.deepEqual(pub.slots, []);
  assert.ok(!('reasons' in pub));
});

test('404: неизвестные услуга и ресурс, услуга без связи с ресурсом', async () => {
  await resetAndMigrate(pool);
  await insertScene();
  await pool.query('INSERT INTO resources (id, name) VALUES ($1, $2)', [
    OTHER_RESOURCE_ID,
    'Другой ресурс',
  ]);

  const cases = [
    [{ ...publicQuery, serviceId: UNKNOWN_SERVICE_ID }, AVAILABILITY_ERROR.SERVICE_NOT_FOUND],
    [{ ...publicQuery, resourceId: UNKNOWN_RESOURCE_ID }, AVAILABILITY_ERROR.RESOURCE_NOT_FOUND],
    [{ ...publicQuery, resourceId: OTHER_RESOURCE_ID }, AVAILABILITY_ERROR.SERVICE_NOT_FOUND],
  ];
  for (const [query, code] of cases) {
    await assert.rejects(
      getAvailability(query, { pool, now: NOW }),
      (error) => error instanceof AvailabilityServiceError && error.status === 404 && error.code === code,
      JSON.stringify(query),
    );
  }
});

test('resourceId не передан — берётся единственный ресурс услуги', async () => {
  await resetAndMigrate(pool);
  await insertScene();

  const { resourceId, ...query } = publicQuery;
  const admin = await getAvailability(query, { pool, audience: 'admin', now: NOW });
  assert.equal(admin.resourceId, RESOURCE_ID);
  const pub = await getAvailability(query, { pool, now: NOW });
  assert.equal(pub.slots.length, 15);
});

test('несколько ресурсов услуги без resourceId — 422 resource_required', async () => {
  await resetAndMigrate(pool);
  await insertScene();
  await pool.query('INSERT INTO resources (id, name) VALUES ($1, $2)', [
    OTHER_RESOURCE_ID,
    'Другой ресурс',
  ]);
  await pool.query(
    'INSERT INTO service_resources (service_id, resource_id) VALUES ($1, $2)',
    [SERVICE_ID, OTHER_RESOURCE_ID],
  );

  const { resourceId, ...query } = publicQuery;
  await assert.rejects(
    getAvailability(query, { pool, now: NOW }),
    (error) => error instanceof AvailabilityServiceError
      && error.status === 422 && error.code === AVAILABILITY_ERROR.RESOURCE_REQUIRED
      && error.field === 'resourceId',
  );
});

test('сверх вместимости: клиент — занято, админ — available с overCapacity', async () => {
  await resetAndMigrate(pool);
  await insertScene();

  const query = { ...publicQuery, people: 9 };
  const pub = await getAvailability(query, { pool, now: NOW });
  for (const slot of pub.slots) {
    assert.equal(slot.status, 'busy');
  }
  const admin = await getAvailability(query, { pool, audience: 'admin', now: NOW });
  for (const slot of admin.slots) {
    assert.equal(slot.available, true);
    assert.equal(slot.overCapacity, true);
    assert.deepEqual(slot.reasons, ['capacity']);
  }
});

test('некорректные параметры — 422', async () => {
  await resetAndMigrate(pool);
  await insertScene();

  await assert.rejects(
    getAvailability({ ...publicQuery, people: 0 }, { pool, now: NOW }),
    (error) => error instanceof AvailabilityServiceError
      && error.status === 422 && error.code === AVAILABILITY_ERROR.PEOPLE_INVALID,
  );
  await assert.rejects(
    getAvailability({ ...publicQuery, date: '2026-02-30' }, { pool, now: NOW }),
    (error) => error instanceof AvailabilityServiceError && error.status === 422,
  );
});

test('расчёт не пишет в БД: состав таблиц и аудит не меняются', async () => {
  await resetAndMigrate(pool);
  await insertScene();
  await insertRequest();
  await insertBooking({ startsAt: local('14:00'), endsAt: local('16:00'), bufferBeforeMin: 30, bufferAfterMin: 30 });

  const tables = [
    'resources', 'services', 'service_resources', 'working_hours',
    'calendar_blocks', 'bookings', 'requests', 'audit_events',
  ];
  const counts = async () => {
    const result = {};
    for (const table of tables) {
      const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${table}`);
      result[table] = rows[0].n;
    }
    return result;
  };

  const before = await counts();
  await getAvailability(publicQuery, { pool, now: NOW });
  await getAvailability(publicQuery, { pool, audience: 'admin', now: NOW });
  await getAvailability({ ...publicQuery, date: '2026-12-14' }, { pool, audience: 'admin', now: NOW });
  const after = await counts();

  assert.deepEqual(after, before);
  assert.equal(after.audit_events, 0);
});