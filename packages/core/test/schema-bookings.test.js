// US-04/T-01: схема броней, EXCLUDE-ограничение пересечений, снимки правил
// и частичный уникальный индекс активной брони заявки.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { createTestPool, resetAndMigrate, withRollback } from './helpers/db.js';

const pool = createTestPool();

const RESOURCE_ID = '11111111-1111-1111-1111-111111111111';
const OTHER_RESOURCE_ID = '33333333-3333-3333-3333-333333333333';
const SERVICE_ID = '22222222-2222-2222-2222-222222222222';
const REQUEST_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const OTHER_REQUEST_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const THIRD_REQUEST_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const BOOKING_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const OTHER_BOOKING_ID = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';

const START = new Date('2026-12-10T14:00:00Z');

after(async () => {
  await pool.end();
});

function minutesAfter(base, minutes) {
  return new Date(base.getTime() + minutes * 60_000);
}

async function insertResource(client, id = RESOURCE_ID) {
  return client.query(
    'INSERT INTO resources (id, name) VALUES ($1, $2) RETURNING *',
    [id, 'Мастерская'],
  );
}

async function insertService(client, id = SERVICE_ID) {
  return client.query(
    `INSERT INTO services (id, slug, title, kind, duration_min, capacity_max)
     VALUES ($1, $2, $3, 'workshop', 120, 8)`,
    [id, `service-${id.slice(0, 8)}`, 'Мастер-класс'],
  );
}

async function insertRequest(client, id = REQUEST_ID) {
  return client.query(
    `INSERT INTO requests (
       id, source, form_type, client_name, contact_type, contact_value,
       consent_version
     ) VALUES ($1, 'site', 'booking', 'Анна', 'phone', '+79085403888', '2026-11-29')`,
    [id],
  );
}

// Базовая сцена: ресурс, услуга, связь и заявка под бронь.
async function insertScene(client) {
  await insertResource(client);
  await insertService(client);
  await client.query(
    'INSERT INTO service_resources (service_id, resource_id) VALUES ($1, $2)',
    [SERVICE_ID, RESOURCE_ID],
  );
  await insertRequest(client);
}

async function insertBooking(client, overrides = {}) {
  const booking = {
    id: BOOKING_ID,
    requestId: REQUEST_ID,
    resourceId: RESOURCE_ID,
    serviceId: SERVICE_ID,
    startsAt: START,
    endsAt: minutesAfter(START, 120),
    durationMin: 120,
    bufferBeforeMin: 0,
    bufferAfterMin: 0,
    priceSnapshot: null,
    people: 1,
    address: null,
    status: 'pending',
    createdBy: 'admin',
    version: 1,
    updatedAt: null,
    ...overrides,
  };
  const occupiedStartsAt =
    overrides.occupiedStartsAt ?? minutesAfter(booking.startsAt, -booking.bufferBeforeMin);
  const occupiedEndsAt =
    overrides.occupiedEndsAt ?? minutesAfter(booking.endsAt, booking.bufferAfterMin);

  return client.query(
    `INSERT INTO bookings (
       id, request_id, resource_id, service_id, starts_at, ends_at,
       occupied_starts_at, occupied_ends_at, duration_min,
       buffer_before_min, buffer_after_min, price_snapshot, people, address,
       status, created_by, version, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9,
       $10, $11, $12, $13, $14,
       $15, $16, $17, COALESCE($18::timestamptz, now())
     )
     RETURNING *`,
    [
      booking.id,
      booking.requestId,
      booking.resourceId,
      booking.serviceId,
      booking.startsAt,
      booking.endsAt,
      occupiedStartsAt,
      occupiedEndsAt,
      booking.durationMin,
      booking.bufferBeforeMin,
      booking.bufferAfterMin,
      booking.priceSnapshot,
      booking.people,
      booking.address,
      booking.status,
      booking.createdBy,
      booking.version,
      booking.updatedAt,
    ],
  );
}

// Ожидаемая ошибка внутри общей транзакции: savepoint сохраняет возможность
// продолжить проверку после отклонённого запроса.
async function expectFailure(client, action, pattern, message, expected = {}) {
  await client.query('SAVEPOINT expected_failure');
  let error;
  try {
    await action();
  } catch (caught) {
    error = caught;
  }

  if (!error) {
    await client.query('RELEASE SAVEPOINT expected_failure');
    assert.fail(message ?? 'ожидалась ошибка');
  }

  assert.match(error.message, pattern, message);
  if (expected.code !== undefined) {
    assert.equal(error.code, expected.code, message);
  }
  if (expected.constraint !== undefined) {
    assert.equal(error.constraint, expected.constraint, message);
  }
  await client.query('ROLLBACK TO SAVEPOINT expected_failure');
  await client.query('RELEASE SAVEPOINT expected_failure');
}

test('бронь создаётся со снимками правил и occupied-интервалом', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertScene(client);
    const { rows } = await insertBooking(client, {
      bufferBeforeMin: 30,
      bufferAfterMin: 30,
      priceSnapshot: '1500.00',
      people: 4,
      address: 'Маяковского 47а',
    });
    const booking = rows[0];

    assert.match(
      booking.id,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    assert.equal(booking.status, 'pending');
    assert.equal(booking.version, 1);
    assert.equal(booking.people, 4);
    assert.equal(booking.duration_min, 120);
    assert.equal(booking.buffer_before_min, 30);
    assert.equal(booking.buffer_after_min, 30);
    assert.equal(booking.price_snapshot, '1500.00');
    assert.deepEqual(booking.occupied_starts_at, minutesAfter(START, -30));
    assert.deepEqual(booking.occupied_ends_at, minutesAfter(START, 150));
    assert.ok(booking.created_at);
    assert.ok(booking.updated_at);
  });
});

test('две подтверждённые брони на пересечении одного ресурса невозможны', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertScene(client);
    await insertRequest(client, OTHER_REQUEST_ID);
    await insertResource(client, OTHER_RESOURCE_ID);
    await insertBooking(client, { status: 'confirmed' });

    await expectFailure(
      client,
      () =>
        insertBooking(client, {
          id: OTHER_BOOKING_ID,
          requestId: OTHER_REQUEST_ID,
          startsAt: minutesAfter(START, 60),
          endsAt: minutesAfter(START, 180),
          status: 'confirmed',
        }),
      /bookings_no_overlap/,
      'пересечение подтверждённых броней должно отклоняться ограничением',
      { code: '23P01', constraint: 'bookings_no_overlap' },
    );

    // Другой ресурс то же время не конфликтует.
    const other = await insertBooking(client, {
      id: OTHER_BOOKING_ID,
      requestId: OTHER_REQUEST_ID,
      resourceId: OTHER_RESOURCE_ID,
      startsAt: minutesAfter(START, 60),
      endsAt: minutesAfter(START, 180),
      status: 'confirmed',
    });
    assert.equal(other.rows[0].status, 'confirmed');
  });
});

test('стык [start, end) разрешён, пересечение на минуту — нет', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertScene(client);
    await insertRequest(client, OTHER_REQUEST_ID);
    await insertRequest(client, THIRD_REQUEST_ID);
    await insertBooking(client, { status: 'confirmed' });

    const touching = await insertBooking(client, {
      id: OTHER_BOOKING_ID,
      requestId: OTHER_REQUEST_ID,
      startsAt: minutesAfter(START, 120),
      endsAt: minutesAfter(START, 240),
      status: 'confirmed',
    });
    assert.equal(touching.rows[0].status, 'confirmed');

    // Свежая заявка: кейс изолирует EXCLUDE, а не частичный уникальный индекс.
    await expectFailure(
      client,
      () =>
        insertBooking(client, {
          id: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
          requestId: THIRD_REQUEST_ID,
          startsAt: minutesAfter(START, 119),
          endsAt: minutesAfter(START, 239),
          status: 'confirmed',
        }),
      /bookings_no_overlap/,
      'пересечение на минуту должно отклоняться',
      { code: '23P01', constraint: 'bookings_no_overlap' },
    );
  });
});

test('буферы входят в занятость: пересечение occupied-интервалов запрещено', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertScene(client);
    await insertRequest(client, OTHER_REQUEST_ID);
    // Занятость первой брони до 16:30 из-за буфера после.
    await insertBooking(client, { status: 'confirmed', bufferAfterMin: 30 });

    // Сырые интервалы стыкуются, но occupied второй брони начинается в 16:00.
    await expectFailure(
      client,
      () =>
        insertBooking(client, {
          id: OTHER_BOOKING_ID,
          requestId: OTHER_REQUEST_ID,
          startsAt: minutesAfter(START, 120),
          endsAt: minutesAfter(START, 240),
          status: 'confirmed',
        }),
      /bookings_no_overlap/,
      'буфер первой брони должен занимать слот',
      { code: '23P01' },
    );

    // Старт после буфера — разрешён.
    const afterBuffer = await insertBooking(client, {
      id: OTHER_BOOKING_ID,
      requestId: OTHER_REQUEST_ID,
      startsAt: minutesAfter(START, 150),
      endsAt: minutesAfter(START, 270),
      status: 'confirmed',
    });
    assert.equal(afterBuffer.rows[0].status, 'confirmed');
  });
});

test('буфер «до» второй брони занимает предыдущий слот', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertScene(client);
    await insertRequest(client, OTHER_REQUEST_ID);
    await insertRequest(client, THIRD_REQUEST_ID);
    // Первая бронь 14:00–16:00 без буферов.
    await insertBooking(client, { status: 'confirmed' });

    // Сырые интервалы стыкуются (16:00), но буфер «до» второй брони
    // отодвигает её occupied назад в 15:30 — пересечение с первой.
    await expectFailure(
      client,
      () =>
        insertBooking(client, {
          id: OTHER_BOOKING_ID,
          requestId: OTHER_REQUEST_ID,
          startsAt: minutesAfter(START, 120),
          endsAt: minutesAfter(START, 240),
          bufferBeforeMin: 30,
          status: 'confirmed',
        }),
      /bookings_no_overlap/,
      'буфер «до» должен занимать предыдущий слот',
      { code: '23P01', constraint: 'bookings_no_overlap' },
    );

    // Старт 16:30 с буфером «до» 30 → occupied с 16:00: стык разрешён.
    const touching = await insertBooking(client, {
      id: OTHER_BOOKING_ID,
      requestId: THIRD_REQUEST_ID,
      startsAt: minutesAfter(START, 150),
      endsAt: minutesAfter(START, 270),
      bufferBeforeMin: 30,
      status: 'confirmed',
    });
    assert.equal(touching.rows[0].status, 'confirmed');
  });
});

test('pending и финальные статусы не участвуют в ограничении', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertScene(client);
    await insertRequest(client, OTHER_REQUEST_ID);
    await insertRequest(client, THIRD_REQUEST_ID);

    // Две pending на один слот.
    await insertBooking(client);
    await insertBooking(client, { id: OTHER_BOOKING_ID, requestId: OTHER_REQUEST_ID });

    // pending + confirmed на один слот.
    await insertBooking(client, {
      id: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
      requestId: THIRD_REQUEST_ID,
      status: 'confirmed',
    });

    // Финальные статусы не конфликтуют с подтверждённой бронью того же слота
    // (вставка пересекается с confirmed выше и прошла бы при расширенном
    // предикате EXCLUDE).
    const finalStatuses = ['declined', 'cancelled', 'completed', 'no_show'];
    for (const [index, status] of finalStatuses.entries()) {
      await insertBooking(client, {
        id: `ffffffff-ffff-ffff-ffff-fffffffffff${index}`,
        requestId: OTHER_REQUEST_ID,
        status,
      });
    }
  });
});

test('подтверждение pending поверх занятого слота падает на ограничении', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertScene(client);
    await insertRequest(client, OTHER_REQUEST_ID);
    await insertBooking(client, { status: 'confirmed' });
    await insertBooking(client, { id: OTHER_BOOKING_ID, requestId: OTHER_REQUEST_ID });

    await expectFailure(
      client,
      () =>
        client.query(
          "UPDATE bookings SET status = 'confirmed', version = 2 WHERE id = $1",
          [OTHER_BOOKING_ID],
        ),
      /bookings_no_overlap/,
      'UPDATE в confirmed обязан проверять пересечение',
      { code: '23P01' },
    );
  });
});

test('одна активная бронь на заявку: повтор не создаёт дубль', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertScene(client);
    await insertBooking(client);

    await expectFailure(
      client,
      () =>
        insertBooking(client, {
          id: OTHER_BOOKING_ID,
          startsAt: minutesAfter(START, 240),
          endsAt: minutesAfter(START, 360),
        }),
      /bookings_active_request_unique/,
      'вторая pending на ту же заявку должна отклоняться',
      { code: '23505' },
    );

    await expectFailure(
      client,
      () =>
        insertBooking(client, {
          id: OTHER_BOOKING_ID,
          status: 'confirmed',
          startsAt: minutesAfter(START, 240),
          endsAt: minutesAfter(START, 360),
        }),
      /bookings_active_request_unique/,
      'confirmed поверх pending той же заявки должен отклоняться',
      { code: '23505' },
    );

    // Отмена освобождает заявку для новой брони.
    await client.query(
      "UPDATE bookings SET status = 'cancelled', version = 2 WHERE id = $1",
      [BOOKING_ID],
    );
    const renewed = await insertBooking(client, {
      id: OTHER_BOOKING_ID,
      startsAt: minutesAfter(START, 240),
      endsAt: minutesAfter(START, 360),
    });
    assert.equal(renewed.rows[0].status, 'pending');
  });
});

test('FK запрещают удаление заявки, ресурса и услуги с бронью', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertScene(client);
    await insertBooking(client);

    for (const [table, id] of [
      ['requests', REQUEST_ID],
      ['resources', RESOURCE_ID],
      ['services', SERVICE_ID],
    ]) {
      await expectFailure(
        client,
        () => client.query(`DELETE FROM ${table} WHERE id = $1`, [id]),
        /violates foreign key constraint|update or delete on table/,
        `удаление ${table} с бронью должно отклоняться`,
        { code: '23503' },
      );
    }
  });
});

test('CHECK-ограничения отсекают некорректные брони', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertScene(client);

    // bookings_occupied_order отдельно не нарушить: он следует из
    // interval_order + buffers_nonnegative + occupied_before/after. Кейс
    // endsAt: START нарушает interval_order (объявлен раньше) — порядок
    // проверки CHECK зафиксирован порядком объявления в миграции.
    const cases = [
      [{ status: 'held' }, /bookings_status_valid/],
      [{ people: 0 }, /bookings_people_positive/],
      [{ address: '   ' }, /bookings_address_not_blank/],
      [{ priceSnapshot: '-1.00' }, /bookings_price_nonnegative/],
      [{ durationMin: 0 }, /bookings_duration_positive/],
      [{ bufferBeforeMin: -1 }, /bookings_buffers_nonnegative/],
      [{ bufferAfterMin: -1 }, /bookings_buffers_nonnegative/],
      [{ createdBy: '  ' }, /bookings_created_by_not_blank/],
      [{ version: 0 }, /bookings_version_positive/],
      [{ endsAt: START }, /bookings_interval_order/],
      [
        { occupiedStartsAt: minutesAfter(START, -1) },
        /bookings_occupied_before/,
      ],
      [
        { occupiedEndsAt: minutesAfter(START, 121) },
        /bookings_occupied_after/,
      ],
    ];

    for (const [overrides, pattern] of cases) {
      await expectFailure(
        client,
        () => insertBooking(client, overrides),
        pattern,
        `ожидалось ограничение для ${JSON.stringify(overrides)}`,
        { code: '23514' },
      );
    }
  });
});

test('версия брони может только возрастать, updated_at обновляется', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertScene(client);
    // updated_at вставки заведомо в прошлом: now() транзакции строго больше,
    // поэтому assert на > реально проверяет триггер touch_updated_at, а не
    // проходит тривиально (в одной транзакции now() не меняется).
    const past = new Date('2020-01-01T00:00:00Z');
    const { rows } = await insertBooking(client, { updatedAt: past });
    const createdAt = rows[0].created_at;
    assert.deepEqual(rows[0].updated_at, past);

    await expectFailure(
      client,
      () =>
        client.query(
          "UPDATE bookings SET status = 'confirmed' WHERE id = $1",
          [BOOKING_ID],
        ),
      /bookings\.version должен возрастать/,
      'изменение без инкремента версии должно отклоняться',
      { code: '23514', constraint: 'bookings_version_must_grow' },
    );

    const updated = await client.query(
      "UPDATE bookings SET status = 'confirmed', version = 2 WHERE id = $1 RETURNING *",
      [BOOKING_ID],
    );
    assert.equal(updated.rows[0].status, 'confirmed');
    assert.equal(updated.rows[0].version, 2);
    assert.deepEqual(updated.rows[0].created_at, createdAt);
    assert.ok(
      updated.rows[0].updated_at > past,
      'триггер обязан поднять updated_at при UPDATE',
    );
  });
});

test('изменение правил услуги не меняет occupied-поля существующей брони', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertScene(client);
    const { rows } = await insertBooking(client, {
      status: 'confirmed',
      bufferBeforeMin: 30,
      bufferAfterMin: 30,
      priceSnapshot: '1500.00',
    });
    const before = rows[0];

    const changed = await client.query(
      `UPDATE services
          SET duration_min = 90, buffer_before_min = 0, buffer_after_min = 60,
              price = 2000, version = version + 1
        WHERE id = $1`,
      [SERVICE_ID],
    );
    assert.equal(changed.rowCount, 1, 'правила услуги должны обновиться');

    const after = await client.query('SELECT * FROM bookings WHERE id = $1', [BOOKING_ID]);
    assert.deepEqual(after.rows[0].occupied_starts_at, before.occupied_starts_at);
    assert.deepEqual(after.rows[0].occupied_ends_at, before.occupied_ends_at);
    assert.equal(after.rows[0].duration_min, 120);
    assert.equal(after.rows[0].buffer_before_min, 30);
    assert.equal(after.rows[0].buffer_after_min, 30);
    assert.equal(after.rows[0].price_snapshot, '1500.00');
  });
});

test('в брони нет имени, контакта и комментария клиента', async () => {
  await resetAndMigrate(pool);

  const { rows } = await pool.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'bookings'`,
  );
  const columns = new Set(rows.map((row) => row.column_name));
  for (const pii of ['client_name', 'contact_type', 'contact_value', 'comment', 'payload']) {
    assert.equal(columns.has(pii), false, `ПДн-колонка в брони: ${pii}`);
  }
  assert.ok(columns.has('address'), 'адрес выезда хранится в брони');
});

test('индексы под ресурс, статус, FK и retention существуют', async () => {
  await resetAndMigrate(pool);

  const { rows } = await pool.query(
    `SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'bookings'`,
  );
  const indexes = new Set(rows.map((row) => row.indexname));
  for (const name of [
    'bookings_active_request_unique',
    'bookings_resource_starts_idx',
    'bookings_status_starts_idx',
    'bookings_request_idx',
    'bookings_service_idx',
    'bookings_retention_idx',
    'bookings_no_overlap',
  ]) {
    assert.ok(indexes.has(name), `нет индекса ${name}`);
  }
});
