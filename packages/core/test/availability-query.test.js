// US-03/T-02: выборка занятости дня. Границы дня в Europe/Saratov, брони
// через полночь, буферы, pending вне занятости, раздельные блокировки,
// отсутствие ПДн, индексный план на десятках тысяч броней и согласованность
// с getBookingRules (TD-049). Запуск: npm run test:db.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { buildDayBusyQuery, loadDayContext } from '../src/db/availability.js';
import { withTransaction } from '../src/db/pool.js';
import { getBookingRules } from '../src/services/rules.js';
import { createTestPool, resetAndMigrate } from './helpers/db.js';
import { SEEDED_CONSENT_VERSION } from './helpers/consent.js';

const pool = createTestPool();

const RESOURCE_ID = '11111111-1111-1111-1111-111111111111';
const OTHER_RESOURCE_ID = '33333333-3333-3333-3333-333333333333';
const SERVICE_ID = '22222222-2222-2222-2222-222222222222';
const REQUEST_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const REQUEST_2 = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const REQUEST_3 = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const REQUEST_4 = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

// Вторник. Саратов (+4): локальный день — [14.12 20:00Z, 15.12 20:00Z).
const DATE = '2026-12-15';
const DAY_START = '2026-12-14T20:00:00.000Z';
const DAY_END = '2026-12-15T20:00:00.000Z';

after(async () => {
  await pool.end();
});

// Услуга и связь — в одной транзакции: отложенный constraint-триггер
// services_resource_required проверяет непустую связь на COMMIT.
async function insertScene({ withHours = true } = {}) {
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
    if (withHours) {
      await client.query(
        `INSERT INTO working_hours (resource_id, day_of_week, opens_at, closes_at)
         VALUES ($1, 2, '11:00', '18:00')`,
        [RESOURCE_ID],
      );
    }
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
  requestId = REQUEST_ID,
  resourceId = RESOURCE_ID,
  serviceId = SERVICE_ID,
  startsAt,
  endsAt,
  bufferBeforeMin = 0,
  bufferAfterMin = 0,
  status = 'confirmed',
  people = 1,
  address = null,
}) {
  const start = new Date(startsAt);
  const end = new Date(endsAt);
  const { rows } = await pool.query(
    `INSERT INTO bookings (
       request_id, resource_id, service_id, starts_at, ends_at,
       occupied_starts_at, occupied_ends_at, duration_min,
       buffer_before_min, buffer_after_min, people, address, status, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'admin')
     RETURNING *`,
    [
      requestId,
      resourceId,
      serviceId,
      start,
      end,
      new Date(start.getTime() - bufferBeforeMin * 60_000),
      new Date(end.getTime() + bufferAfterMin * 60_000),
      Math.round((end - start) / 60_000),
      bufferBeforeMin,
      bufferAfterMin,
      people,
      address,
      status,
    ],
  );
  return rows[0];
}

async function insertBlock({ startsAt, endsAt, kind = 'repair', note = null }) {
  const { rows } = await pool.query(
    `INSERT INTO calendar_blocks (resource_id, starts_at, ends_at, kind, note, created_by)
     VALUES ($1, $2, $3, $4, $5, 'owner-1') RETURNING *`,
    [RESOURCE_ID, startsAt, endsAt, kind, note],
  );
  return rows[0];
}

test('loadDayContext: состав снимка и границы дня в Europe/Saratov', async () => {
  await resetAndMigrate(pool);
  await insertScene();
  await insertRequest();
  await insertBooking({
    startsAt: '2026-12-15T14:00:00+04:00',
    endsAt: '2026-12-15T16:00:00+04:00',
    bufferBeforeMin: 30,
    bufferAfterMin: 30,
    people: 4,
  });
  const block = await insertBlock({
    startsAt: '2026-12-15T12:00:00+04:00',
    endsAt: '2026-12-15T13:00:00+04:00',
  });

  const ctx = await loadDayContext(RESOURCE_ID, DATE, { pool });

  assert.equal(ctx.resource.id, RESOURCE_ID);
  assert.equal(ctx.resource.name, 'Мастерская');
  assert.equal(ctx.date, DATE);
  assert.equal(ctx.weekday, 2);
  assert.deepEqual(ctx.day, { startsAt: DAY_START, endsAt: DAY_END });

  assert.equal(ctx.services.length, 1);
  assert.equal(ctx.services[0].id, SERVICE_ID);
  assert.equal(ctx.services[0].durationMin, 120);
  assert.deepEqual(ctx.services[0].resourceIds, [RESOURCE_ID]);

  assert.equal(ctx.workingHours.length, 1);
  assert.equal(ctx.workingHours[0].dayOfWeek, 2);
  assert.equal(ctx.workingHours[0].opensAt, '11:00');
  assert.equal(ctx.workingHours[0].closesAt, '18:00');
  assert.equal(ctx.workingHours[0].active, true);

  // Блокировки и брони — раздельные списки.
  assert.deepEqual(ctx.blocks, [
    {
      id: block.id,
      resourceId: RESOURCE_ID,
      startsAt: '2026-12-15T08:00:00.000Z',
      endsAt: '2026-12-15T09:00:00.000Z',
      kind: 'repair',
    },
  ]);
  assert.deepEqual(ctx.busy, [
    {
      startsAt: '2026-12-15T10:00:00.000Z',
      endsAt: '2026-12-15T12:00:00.000Z',
      occupiedStartsAt: '2026-12-15T09:30:00.000Z',
      occupiedEndsAt: '2026-12-15T12:30:00.000Z',
      serviceId: SERVICE_ID,
      requestId: REQUEST_ID,
      people: 4,
    },
  ]);
});

test('бронь через полночь возвращается целиком, соседние дни не попадают', async () => {
  await resetAndMigrate(pool);
  await insertScene({ withHours: false });
  for (const id of [REQUEST_ID, REQUEST_2, REQUEST_3, REQUEST_4]) {
    await insertRequest(id);
  }
  // A: начинается 14.12, заканчивается 15.12 — входит в оба дня целиком.
  await insertBooking({
    requestId: REQUEST_ID,
    startsAt: '2026-12-14T23:30:00+04:00',
    endsAt: '2026-12-15T00:30:00+04:00',
  });
  // B: начинается 15.12, заканчивается 16.12.
  await insertBooking({
    requestId: REQUEST_2,
    startsAt: '2026-12-15T23:30:00+04:00',
    endsAt: '2026-12-16T00:30:00+04:00',
  });
  // C и D: целиком в соседних днях.
  await insertBooking({
    requestId: REQUEST_3,
    startsAt: '2026-12-14T10:00:00+04:00',
    endsAt: '2026-12-14T12:00:00+04:00',
  });
  await insertBooking({
    requestId: REQUEST_4,
    startsAt: '2026-12-16T10:00:00+04:00',
    endsAt: '2026-12-16T12:00:00+04:00',
  });

  const ctx = await loadDayContext(RESOURCE_ID, DATE, { pool });
  assert.deepEqual(
    ctx.busy.map((item) => [item.startsAt, item.endsAt]),
    [
      ['2026-12-14T19:30:00.000Z', '2026-12-14T20:30:00.000Z'],
      ['2026-12-15T19:30:00.000Z', '2026-12-15T20:30:00.000Z'],
    ],
    'брони через полночь не обрезаются границами дня',
  );

  const previous = await loadDayContext(RESOURCE_ID, '2026-12-14', { pool });
  assert.deepEqual(
    previous.busy.map((item) => item.startsAt),
    ['2026-12-14T06:00:00.000Z', '2026-12-14T19:30:00.000Z'],
  );
});

test('границы дня [start, end): конец ровно в полночь не занимает день', async () => {
  await resetAndMigrate(pool);
  await insertScene({ withHours: false });
  for (const id of [REQUEST_ID, REQUEST_2, REQUEST_3]) {
    await insertRequest(id);
  }
  // Заканчивается ровно в начало дня — полуинтервал не пересекается.
  await insertBooking({
    requestId: REQUEST_ID,
    startsAt: '2026-12-14T22:00:00+04:00',
    endsAt: '2026-12-15T00:00:00+04:00',
  });
  // Начинается ровно в конец дня — уже следующий день.
  await insertBooking({
    requestId: REQUEST_2,
    startsAt: '2026-12-16T00:00:00+04:00',
    endsAt: '2026-12-16T02:00:00+04:00',
  });
  // Начинается ровно в начало дня — входит.
  await insertBooking({
    requestId: REQUEST_3,
    startsAt: '2026-12-15T00:00:00+04:00',
    endsAt: '2026-12-15T02:00:00+04:00',
  });

  const ctx = await loadDayContext(RESOURCE_ID, DATE, { pool });
  assert.deepEqual(
    ctx.busy.map((item) => item.startsAt),
    ['2026-12-14T20:00:00.000Z'],
  );
});

test('буфер «до» затягивает бронь следующего дня в предыдущий', async () => {
  await resetAndMigrate(pool);
  await insertScene({ withHours: false });
  await insertRequest();
  // Старт 15.12 00:10, буфер «до» 30 → занятость с 14.12 23:40.
  await insertBooking({
    startsAt: '2026-12-15T00:10:00+04:00',
    endsAt: '2026-12-15T02:00:00+04:00',
    bufferBeforeMin: 30,
  });

  const previous = await loadDayContext(RESOURCE_ID, '2026-12-14', { pool });
  assert.deepEqual(
    previous.busy.map((item) => [item.startsAt, item.occupiedStartsAt]),
    [['2026-12-14T20:10:00.000Z', '2026-12-14T19:40:00.000Z']],
    'сырой старт вне дня, но буфер занимает предыдущий день',
  );
});

test('буфер «после» затягивает бронь предыдущего дня в текущий', async () => {
  await resetAndMigrate(pool);
  await insertScene({ withHours: false });
  await insertRequest();
  // Конец 14.12 23:50, буфер «после» 30 → занятость до 15.12 00:20.
  await insertBooking({
    startsAt: '2026-12-14T22:00:00+04:00',
    endsAt: '2026-12-14T23:50:00+04:00',
    bufferAfterMin: 30,
  });

  const ctx = await loadDayContext(RESOURCE_ID, DATE, { pool });
  assert.deepEqual(
    ctx.busy.map((item) => [item.endsAt, item.occupiedEndsAt]),
    [['2026-12-14T19:50:00.000Z', '2026-12-14T20:20:00.000Z']],
    'сырой конец вне дня, но буфер занимает текущий день',
  );
});

test('pending и заявки без брони не занимают слот', async () => {
  await resetAndMigrate(pool);
  await insertScene({ withHours: false });
  for (const id of [REQUEST_ID, REQUEST_2, REQUEST_3, REQUEST_4]) {
    await insertRequest(id);
  }
  await insertBooking({
    requestId: REQUEST_ID,
    startsAt: '2026-12-15T14:00:00+04:00',
    endsAt: '2026-12-15T16:00:00+04:00',
  });
  await insertBooking({
    requestId: REQUEST_2,
    startsAt: '2026-12-15T17:00:00+04:00',
    endsAt: '2026-12-15T18:00:00+04:00',
    status: 'pending',
  });
  await insertBooking({
    requestId: REQUEST_3,
    startsAt: '2026-12-15T11:00:00+04:00',
    endsAt: '2026-12-15T12:00:00+04:00',
    status: 'cancelled',
  });
  // Подтверждённая заявка без брони: занятость не создаёт.
  await pool.query(
    'UPDATE requests SET status = $2, version = version + 1 WHERE id = $1',
    [REQUEST_4, 'confirmed'],
  );

  const ctx = await loadDayContext(RESOURCE_ID, DATE, { pool });
  assert.deepEqual(
    ctx.busy.map((item) => item.requestId),
    [REQUEST_ID],
  );
});

test('блокировка на весь день возвращается отдельно от броней', async () => {
  await resetAndMigrate(pool);
  await insertScene({ withHours: false });
  await insertRequest();
  await insertBooking({
    startsAt: '2026-12-15T14:00:00+04:00',
    endsAt: '2026-12-15T16:00:00+04:00',
  });
  await insertBlock({
    startsAt: '2026-12-15T00:00:00+04:00',
    endsAt: '2026-12-16T00:00:00+04:00',
    kind: 'day_off',
  });

  const ctx = await loadDayContext(RESOURCE_ID, DATE, { pool });
  assert.equal(ctx.blocks.length, 1);
  assert.equal(ctx.blocks[0].kind, 'day_off');
  assert.equal(ctx.blocks[0].startsAt, DAY_START);
  assert.equal(ctx.blocks[0].endsAt, DAY_END);
  assert.equal(ctx.busy.length, 1);
});

test('в выборке доступности нет ПДн: адрес, заметка, имя, контакт, комментарий', async () => {
  await resetAndMigrate(pool);
  await insertScene({ withHours: false });
  await insertRequest();
  await insertBooking({
    startsAt: '2026-12-15T14:00:00+04:00',
    endsAt: '2026-12-15T16:00:00+04:00',
    address: 'Маяковского 47а',
  });
  await insertBlock({
    startsAt: '2026-12-15T12:00:00+04:00',
    endsAt: '2026-12-15T13:00:00+04:00',
    kind: 'personal',
    note: 'личная заметка мастера',
  });

  const ctx = await loadDayContext(RESOURCE_ID, DATE, { pool });

  assert.deepEqual(Object.keys(ctx.busy[0]).sort(), [
    'endsAt',
    'occupiedEndsAt',
    'occupiedStartsAt',
    'people',
    'requestId',
    'serviceId',
    'startsAt',
  ]);
  assert.deepEqual(Object.keys(ctx.blocks[0]).sort(), [
    'endsAt',
    'id',
    'kind',
    'resourceId',
    'startsAt',
  ]);

  const json = JSON.stringify(ctx);
  for (const secret of [
    'Маяковского 47а',
    'личная заметка мастера',
    'Анна',
    '+79085403888',
    'Позвонить после 18:00',
  ]) {
    assert.equal(json.includes(secret), false, `в выборке не должно быть «${secret}»`);
  }
});

test('loadDayContext и getBookingRules дают одну конфигурацию дня (TD-049)', async () => {
  await resetAndMigrate(pool);
  await insertScene();
  await insertRequest();
  await insertBooking({
    startsAt: '2026-12-15T14:00:00+04:00',
    endsAt: '2026-12-15T16:00:00+04:00',
  });
  await insertBlock({
    startsAt: '2026-12-15T12:00:00+04:00',
    endsAt: '2026-12-15T13:00:00+04:00',
    note: 'свободный текст',
  });
  // Блокировка через полночь: семантика пересечения дня обязана совпадать.
  await insertBlock({
    startsAt: '2026-12-15T23:00:00+04:00',
    endsAt: '2026-12-16T01:00:00+04:00',
    kind: 'sanitary',
  });

  const ctx = await loadDayContext(RESOURCE_ID, DATE, { pool });
  const rules = await getBookingRules(RESOURCE_ID, DATE, { pool });

  assert.deepEqual(ctx.day, rules.day);
  assert.equal(ctx.date, rules.date);
  assert.equal(ctx.weekday, rules.weekday);
  assert.deepEqual(ctx.resource, rules.resource);
  assert.deepEqual(ctx.services, rules.services);
  assert.deepEqual(ctx.workingHours, rules.workingHours);
  assert.deepEqual(ctx.blocks, rules.blocks);
  assert.equal(ctx.blocks.length, 2);
});

test('ресурс не найден → resource: null; некорректная дата → TypeError', async () => {
  await resetAndMigrate(pool);
  await insertScene({ withHours: false });

  const missing = await loadDayContext(
    '00000000-0000-4000-8000-000000000099',
    DATE,
    { pool },
  );
  assert.equal(missing.resource, null);
  assert.deepEqual(missing.services, []);
  assert.deepEqual(missing.workingHours, []);
  assert.deepEqual(missing.blocks, []);
  assert.deepEqual(missing.busy, []);
  assert.deepEqual(missing.day, { startsAt: DAY_START, endsAt: DAY_END });

  await assert.rejects(
    loadDayContext(RESOURCE_ID, '2026-02-30', { pool }),
    TypeError,
  );
  await assert.rejects(loadDayContext(RESOURCE_ID, '15.12.2026', { pool }), TypeError);
});

test('EXPLAIN: десятки тысяч броней — индексный план без seq scan', async () => {
  await resetAndMigrate(pool);
  const ROWS = 40_000;
  const BASE = '2025-01-01T00:00:00Z';
  const QUERY_DATE = '2028-06-15';
  const QUERY_DAY_START = '2028-06-14T20:00:00.000Z';
  const QUERY_DAY_END = '2028-06-15T20:00:00.000Z';

  await withTransaction(pool, async (client) => {
    await client.query('INSERT INTO resources (id, name) VALUES ($1, $2), ($3, $4)', [
      RESOURCE_ID,
      'Мастерская',
      OTHER_RESOURCE_ID,
      'Выезд',
    ]);
    await client.query(
      `INSERT INTO services (id, slug, title, kind, duration_min, capacity_max)
       VALUES ($1, 'master-klass', 'Мастер-класс', 'workshop', 60, 8)`,
      [SERVICE_ID],
    );
    await client.query(
      'INSERT INTO service_resources (service_id, resource_id) VALUES ($1, $2), ($1, $3)',
      [SERVICE_ID, RESOURCE_ID, OTHER_RESOURCE_ID],
    );
  });
  await pool.query(
    `INSERT INTO requests (source, form_type, client_name, contact_type, contact_value, consent_version)
     SELECT 'site', 'booking', 'Клиент ' || g, 'phone',
            '+7 (908) ' || lpad((g % 1000)::text, 3, '0') || '-' ||
            lpad(((g / 1000) % 100)::text, 2, '0') || '-' || lpad((g / 100000)::text, 2, '0'),
            $1
     FROM generate_series(1, $2) AS g`,
    [SEEDED_CONSENT_VERSION, ROWS],
  );
  // Шаг 120 минут при длительности 60: подтверждённые брони одного ресурса
  // не пересекаются (EXCLUDE). Каждая десятая — pending.
  await pool.query(
    `INSERT INTO bookings (
       request_id, resource_id, service_id, starts_at, ends_at,
       occupied_starts_at, occupied_ends_at, duration_min, status, created_by
     )
     WITH numbered AS (SELECT id, row_number() OVER (ORDER BY number) AS g FROM requests)
     SELECT id,
            CASE WHEN g % 2 = 0 THEN $1::uuid ELSE $2::uuid END,
            $3::uuid,
            $4::timestamptz + (g * 120 || ' minutes')::interval,
            $4::timestamptz + (g * 120 + 60 || ' minutes')::interval,
            $4::timestamptz + (g * 120 || ' minutes')::interval,
            $4::timestamptz + (g * 120 + 60 || ' minutes')::interval,
            60,
            CASE WHEN g % 10 = 0 THEN 'pending' ELSE 'confirmed' END,
            'seed'
     FROM numbered`,
    [RESOURCE_ID, OTHER_RESOURCE_ID, SERVICE_ID, BASE],
  );
  // Visibility map и статистика: без них планировщик выбрал бы seq scan.
  await pool.query('VACUUM ANALYZE bookings');

  const { text, params } = buildDayBusyQuery({
    resourceId: RESOURCE_ID,
    startsAt: QUERY_DAY_START,
    endsAt: QUERY_DAY_END,
  });
  const { rows: planRows } = await pool.query(`EXPLAIN (FORMAT JSON) ${text}`, params);
  const plan = JSON.stringify(planRows[0]['QUERY PLAN']);
  assert.equal(
    plan.includes('Seq Scan on bookings'),
    false,
    `план не должен сканировать bookings целиком: ${plan.slice(0, 400)}`,
  );
  assert.ok(
    plan.includes('bookings_no_overlap'),
    `ожидается GiST-индекс EXCLUDE-ограничения: ${plan.slice(0, 400)}`,
  );

  // Живой прогон: для этой сцены пересечение дня равно старту внутри дня
  // (длительность 60, шаг 120, буферов нет) — независимая проверка количества.
  const { rows: expectedRows } = await pool.query(
    `SELECT count(*)::int AS n FROM bookings
      WHERE resource_id = $1 AND status = 'confirmed'
        AND starts_at >= $2::timestamptz AND starts_at < $3::timestamptz`,
    [RESOURCE_ID, QUERY_DAY_START, QUERY_DAY_END],
  );
  const ctx = await loadDayContext(RESOURCE_ID, QUERY_DATE, { pool });
  assert.ok(ctx.busy.length > 0);
  assert.equal(ctx.busy.length, expectedRows[0].n);
  for (const item of ctx.busy) {
    assert.ok(item.occupiedStartsAt < QUERY_DAY_END);
    assert.ok(item.occupiedEndsAt > QUERY_DAY_START);
  }
});