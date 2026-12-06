import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { createTestPool, resetAndMigrate, withRollback } from './helpers/db.js';

const pool = createTestPool();

const REQUEST_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const OTHER_REQUEST_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const RESOURCE_ID = '11111111-1111-1111-1111-111111111111';
const OTHER_RESOURCE_ID = '33333333-3333-3333-3333-333333333333';
const SERVICE_ID = '22222222-2222-2222-2222-222222222222';
const ASSIGNEE_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

after(async () => {
  await pool.end();
});

async function insertRequest(client, overrides = {}) {
  const request = {
    id: REQUEST_ID,
    source: 'site',
    formType: 'booking',
    status: 'new',
    clientName: 'Анна',
    contactType: 'phone',
    contactValue: '+79085403888',
    comment: null,
    payload: '{}',
    // Версия из реестра (миграция 0009): FK не пропустит произвольную строку.
    consentVersion: '2026-11-29',
    serviceId: null,
    resourceId: null,
    desiredStartAt: null,
    people: 1,
    address: null,
    priceSnapshot: null,
    firstResponseAt: null,
    dedupeHint: null,
    assignedTo: null,
    assignedAt: null,
    version: 1,
    createdAt: null,
    ...overrides,
  };

  return client.query(
    `INSERT INTO requests (
       id, source, form_type, status, client_name, contact_type, contact_value,
       comment, payload, consent_version, service_id, resource_id,
       desired_start_at, people, address, price_snapshot, first_response_at,
       dedupe_hint, assigned_to, assigned_at, version, created_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7,
       $8, $9::jsonb, $10, $11, $12,
       $13, $14, $15, $16, $17,
       $18, $19, $20, $21, COALESCE($22::timestamptz, now())
     )
     RETURNING *`,
    [
      request.id,
      request.source,
      request.formType,
      request.status,
      request.clientName,
      request.contactType,
      request.contactValue,
      request.comment,
      request.payload,
      request.consentVersion,
      request.serviceId,
      request.resourceId,
      request.desiredStartAt,
      request.people,
      request.address,
      request.priceSnapshot,
      request.firstResponseAt,
      request.dedupeHint,
      request.assignedTo,
      request.assignedAt,
      request.version,
      request.createdAt,
    ],
  );
}

async function insertHistory(client, overrides = {}) {
  const history = {
    requestId: REQUEST_ID,
    fromStatus: null,
    toStatus: 'new',
    actor: 'client',
    source: 'site',
    reason: null,
    ...overrides,
  };

  return client.query(
    `INSERT INTO request_status_history
       (request_id, from_status, to_status, actor, source, reason)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [
      history.requestId,
      history.fromStatus,
      history.toStatus,
      history.actor,
      history.source,
      history.reason,
    ],
  );
}

// Ожидаемая ошибка внутри общей транзакции: savepoint сохраняет возможность
// продолжить проверку после отклонённого запроса. Дополнительно можно
// зафиксировать SQLSTATE и имя constraint.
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

async function linkService(client) {
  return client.query(
    'INSERT INTO service_resources (service_id, resource_id) VALUES ($1, $2)',
    [SERVICE_ID, RESOURCE_ID],
  );
}

test('заявка создаётся без слота: UUID, номер, статус new и нормализованный контакт', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    const { rows } = await insertRequest(client);
    const request = rows[0];

    assert.match(
      request.id,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    assert.ok(Number(request.number) > 0, 'номер должен быть положительным');
    assert.notEqual(request.number, request.id, 'номер не равен UUID');
    assert.equal(request.status, 'new');
    assert.equal(request.source, 'site');
    assert.equal(request.form_type, 'booking');
    assert.equal(request.contact_type, 'phone');
    assert.equal(request.contact_value, '+79085403888');
    assert.equal(request.people, 1);
    assert.equal(request.version, 1);
    assert.deepEqual(request.payload, {});
    assert.equal(request.service_id, null, 'заявка может существовать без услуги');
    assert.equal(request.resource_id, null, 'заявка может существовать без ресурса');
    assert.equal(request.desired_start_at, null, 'заявка может существовать без слота');
    assert.ok(request.created_at);
    assert.ok(request.updated_at);
  });
});

test('номера заявок уникальны и не меняются', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    const first = await insertRequest(client);
    const second = await insertRequest(client, { id: OTHER_REQUEST_ID });
    assert.notEqual(first.rows[0].number, second.rows[0].number);

    await expectFailure(
      client,
      () =>
        client.query(
          'UPDATE requests SET number = number + 1 WHERE id = $1',
          [REQUEST_ID],
        ),
      /can only be updated to DEFAULT|requests\.number неизменяем/,
    );

    await expectFailure(
      client,
      () =>
        client.query(
          'UPDATE requests SET number = DEFAULT WHERE id = $1',
          [REQUEST_ID],
        ),
      /requests\.number неизменяем/,
    );

    await expectFailure(
      client,
      () =>
        client.query(
          `INSERT INTO requests (
             number, source, form_type, client_name, contact_type,
             contact_value, consent_version
           ) VALUES (999, 'site', 'booking', 'Анна', 'phone', '+79085403888', '2026-11-29')`,
        ),
      /non-DEFAULT|GENERATED ALWAYS/,
    );
  });
});

test('версия заявки может только возрастать', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertRequest(client);

    await expectFailure(
      client,
      () =>
        client.query(
          "UPDATE requests SET status = 'pending' WHERE id = $1",
          [REQUEST_ID],
        ),
      /requests\.version должен возрастать/,
      'изменение без инкремента версии должно отклоняться',
      { code: '23514', constraint: 'requests_version_must_grow' },
    );

    await client.query(
      `UPDATE requests
          SET status = 'pending', version = version + 1
        WHERE id = $1`,
      [REQUEST_ID],
    );

    const { rows } = await client.query(
      'SELECT status, version FROM requests WHERE id = $1',
      [REQUEST_ID],
    );
    assert.equal(rows[0].status, 'pending');
    assert.equal(rows[0].version, 2);

    await expectFailure(
      client,
      () =>
        client.query(
          'UPDATE requests SET version = version WHERE id = $1',
          [REQUEST_ID],
        ),
      /requests\.version должен возрастать/,
      'равная версия не является ростом',
      { code: '23514', constraint: 'requests_version_must_grow' },
    );
  });
});

test('bulk UPDATE без роста версии откатывает все строки', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertRequest(client);
    await insertRequest(client, { id: OTHER_REQUEST_ID });

    await client.query('UPDATE requests SET version = version + 1');
    const grown = await client.query(
      'SELECT version FROM requests ORDER BY id',
    );
    assert.deepEqual(
      grown.rows.map((row) => row.version),
      [2, 2],
      'bulk UPDATE с version + 1 должен обновить обе заявки',
    );

    await expectFailure(
      client,
      () => client.query("UPDATE requests SET status = 'pending'"),
      /requests\.version должен возрастать/,
      'bulk UPDATE без инкремента должен откатиться целиком',
      { code: '23514', constraint: 'requests_version_must_grow' },
    );

    const unchanged = await client.query(
      'SELECT status, version FROM requests ORDER BY id',
    );
    assert.deepEqual(
      unchanged.rows.map((row) => [row.status, row.version]),
      [
        ['new', 2],
        ['new', 2],
      ],
      'частичного bulk-обновления быть не должно',
    );
  });
});

test('check-ограничения заявки не пропускают невалидные значения', async () => {
  await resetAndMigrate(pool);

  const cases = [
    [{ source: 'max' }, /requests_source_valid/],
    [{ formType: 'other' }, /requests_form_type_valid/],
    [{ status: 'done' }, /requests_status_valid/],
    [{ clientName: ' ' }, /requests_client_name_not_blank/],
    [{ contactType: 'whatsapp' }, /requests_contact_type_valid/],
    [{ contactValue: ' ' }, /requests_contact_value_not_blank/],
    [
      { contactType: 'email', contactValue: 'Anna@Example.com' },
      /requests_email_lowercase/,
    ],
    [{ payload: '[]' }, /requests_payload_object/],
    [{ consentVersion: ' ' }, /requests_consent_version_not_blank/],
    [{ people: 0 }, /requests_people_positive/],
    [{ address: '  ' }, /requests_address_not_blank/],
    [{ priceSnapshot: '-0.01' }, /requests_price_nonnegative/],
    [{ version: 0 }, /requests_version_positive/],
    [{ dedupeHint: ' ' }, /requests_dedupe_hint_not_blank/],
    [
      {
        createdAt: '2026-01-02T00:00:00Z',
        firstResponseAt: '2026-01-01T00:00:00Z',
      },
      /requests_first_response_after_creation/,
    ],
    [
      { assignedTo: ASSIGNEE_ID, assignedAt: null },
      /requests_assigned_pair/,
    ],
    [
      { assignedTo: null, assignedAt: '2026-01-01T00:00:00Z' },
      /requests_assigned_pair/,
    ],
  ];

  for (const [overrides, pattern] of cases) {
    await withRollback(pool, async (client) => {
      await assert.rejects(() => insertRequest(client, overrides), pattern);
    });
  }
});

test('история статусов хранит переход и не редактируется приложением', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertRequest(client);
    const { rows } = await insertHistory(client);
    assert.equal(rows[0].from_status, null);
    assert.equal(rows[0].to_status, 'new');
    assert.equal(rows[0].actor, 'client');
    assert.equal(rows[0].source, 'site');
    assert.ok(rows[0].created_at);

    await assert.rejects(
      () =>
        client.query(
          "UPDATE request_status_history SET reason = 'tampered'",
        ),
      /append-only/,
    );
  });

  await withRollback(pool, async (client) => {
    await insertRequest(client);
    await insertHistory(client);
    await expectFailure(
      client,
      () => insertHistory(client),
      /request_status_history_creation_unique|duplicate key/,
      'у заявки не должно быть двух записей о создании',
    );
  });

  await withRollback(pool, async (client) => {
    await insertRequest(client);
    await insertHistory(client);
    await assert.rejects(
      () => client.query('DELETE FROM request_status_history'),
      /append-only/,
    );
  });

  await withRollback(pool, async (client) => {
    await insertRequest(client);
    await insertHistory(client);
    await assert.rejects(
      () => client.query('TRUNCATE request_status_history'),
      /append-only/,
    );
  });
});

test('история статусов проверяет статусы, актора и источник', async () => {
  await resetAndMigrate(pool);

  const cases = [
    [{ fromStatus: 'done' }, /request_status_history_from_status_valid/],
    [
      { fromStatus: 'new', toStatus: 'done' },
      /request_status_history_to_status_valid/,
    ],
    [
      { fromStatus: null, toStatus: 'pending' },
      /request_status_history_creation_to_new/,
    ],
    [
      { fromStatus: 'new', toStatus: 'new' },
      /request_status_history_status_change/,
    ],
    [{ actor: ' ' }, /request_status_history_actor_not_blank/],
    [{ source: 'web' }, /request_status_history_source_valid/],
    [{ reason: ' ' }, /request_status_history_reason_not_blank/],
  ];

  for (const [overrides, pattern] of cases) {
    await withRollback(pool, async (client) => {
      await insertRequest(client);
      await assert.rejects(() => insertHistory(client, overrides), pattern);
    });
  }

  await withRollback(pool, async (client) => {
    await assert.rejects(
      () =>
        insertHistory(client, {
          requestId: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
        }),
      /violates foreign key/,
      'история без существующей заявки не должна сохраняться',
    );
  });
});

test('ключ идемпотентности уникален в области и не создаёт вторую заявку', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertRequest(client);

    const insertKey = (overrides = {}) => {
      const value = {
        scope: 'request_create',
        key: 'idem-1',
        requestId: REQUEST_ID,
        requestHash: 'hash-1',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        ...overrides,
      };
      return client.query(
        `INSERT INTO idempotency_keys
           (scope, key, request_id, request_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          value.scope,
          value.key,
          value.requestId,
          value.requestHash,
          value.expiresAt,
        ],
      );
    };

    await insertKey();
    await expectFailure(
      client,
      () => insertKey(),
      /idempotency_keys_pkey|duplicate key/,
    );

    await insertKey({ scope: 'request_action' });

    await expectFailure(
      client,
      () => insertKey({ key: 'idem-2', requestHash: ' ' }),
      /idempotency_keys_request_hash_not_blank/,
    );
    await expectFailure(
      client,
      () => insertKey({ key: 'idem-3', scope: ' ' }),
      /idempotency_keys_scope_not_blank/,
    );
    await expectFailure(
      client,
      () => insertKey({ key: ' ' }),
      /idempotency_keys_key_not_blank/,
    );
    await expectFailure(
      client,
      () => insertKey({ key: 'idem-4', expiresAt: '2000-01-01T00:00:00Z' }),
      /idempotency_keys_expiry_after_creation/,
    );
    await expectFailure(
      client,
      () => insertKey({ key: 'x'.repeat(256) }),
      /idempotency_keys_key_length/,
    );
    await expectFailure(
      client,
      () => insertKey({ key: 'idem-5', scope: 's'.repeat(65) }),
      /idempotency_keys_scope_length/,
    );
    await expectFailure(
      client,
      () => insertKey({ key: 'idem-6', requestHash: 'h'.repeat(256) }),
      /idempotency_keys_request_hash_length/,
    );
  });

  await withRollback(pool, async (client) => {
    await assert.rejects(
      () =>
        client.query(
          `INSERT INTO idempotency_keys
             (scope, key, request_id, request_hash, expires_at)
           VALUES ('request_create', 'idem-unknown',
                   'dddddddd-dddd-dddd-dddd-dddddddddddd', 'hash',
                   now() + interval '1 hour')`,
        ),
      /violates foreign key/,
    );
  });
});

test('удаление заявки не разрушает историю, анонимизация её сохраняет', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertRequest(client);
    await insertHistory(client);

    await expectFailure(
      client,
      () => client.query('DELETE FROM requests WHERE id = $1', [REQUEST_ID]),
      /violates foreign key/,
      'заявку с историей нельзя удалить каскадом',
    );

    await client.query(
      `UPDATE requests
          SET client_name = 'Аноним',
              contact_type = 'email',
              contact_value = 'deleted@example.invalid',
              comment = NULL,
              version = version + 1
        WHERE id = $1`,
      [REQUEST_ID],
    );

    const request = await client.query(
      'SELECT client_name, contact_value FROM requests WHERE id = $1',
      [REQUEST_ID],
    );
    assert.equal(request.rows[0].client_name, 'Аноним');
    assert.equal(request.rows[0].contact_value, 'deleted@example.invalid');

    const history = await client.query(
      'SELECT actor, from_status, to_status FROM request_status_history WHERE request_id = $1',
      [REQUEST_ID],
    );
    assert.equal(history.rowCount, 1);
    assert.deepEqual(history.rows[0], {
      actor: 'client',
      from_status: null,
      to_status: 'new',
    });
  });
});

test('архивация ресурса и услуги не удаляет связанные заявки каскадом', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertResource(client);
    await insertService(client);
    await linkService(client);
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    await insertRequest(client, { serviceId: SERVICE_ID, resourceId: RESOURCE_ID });

    await expectFailure(
      client,
      () => client.query('DELETE FROM services WHERE id = $1', [SERVICE_ID]),
      /violates foreign key/,
    );
    await expectFailure(
      client,
      () => client.query('DELETE FROM resources WHERE id = $1', [RESOURCE_ID]),
      /violates foreign key/,
    );
  });

  await withRollback(pool, async (client) => {
    await insertResource(client, OTHER_RESOURCE_ID);
    await insertRequest(client, { resourceId: OTHER_RESOURCE_ID });

    await expectFailure(
      client,
      () =>
        client.query('DELETE FROM resources WHERE id = $1', [
          OTHER_RESOURCE_ID,
        ]),
      /violates foreign key/,
      'ресурс заявки не удаляется каскадом',
    );
  });
});

test('индексы поиска и идемпотентности созданы', async () => {
  await resetAndMigrate(pool);

  const { rows } = await pool.query(
    `SELECT indexname
       FROM pg_indexes
      WHERE schemaname = 'public'
        AND tablename IN ('requests', 'request_status_history', 'idempotency_keys')`,
  );
  const names = new Set(rows.map((row) => row.indexname));

  for (const name of [
    'requests_number_unique',
    'requests_status_created_idx',
    'requests_contact_idx',
    'requests_desired_start_idx',
    'requests_assigned_idx',
    'request_status_history_request_idx',
    'request_status_history_creation_unique',
    'idempotency_keys_pkey',
    'idempotency_keys_request_idx',
    'idempotency_keys_expires_idx',
  ]) {
    assert.ok(names.has(name), `не найден индекс ${name}`);
  }
});

test('публичных прав на заявки, историю и ключи нет', async () => {
  await resetAndMigrate(pool);

  const { rows } = await pool.query(
    `SELECT table_name
       FROM information_schema.table_privileges
      WHERE table_schema = 'public'
        AND grantee = 'PUBLIC'
        AND table_name IN ('requests', 'request_status_history', 'idempotency_keys')`,
  );
  assert.deepEqual(rows, []);
});
