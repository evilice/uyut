import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { createTestPool, resetAndMigrate, withRollback } from './helpers/db.js';
import { withTransaction } from '../src/db/pool.js';
import { appendAudit } from '../src/db/audit.js';
import { mapService } from '../src/db/mappers.js';

const pool = createTestPool();

const RESOURCE_ID = '11111111-1111-1111-1111-111111111111';
const SERVICE_ID = '22222222-2222-2222-2222-222222222222';

after(async () => {
  await pool.end();
});

async function insertResource(client, id = RESOURCE_ID, name = 'Мастерская') {
  return client.query(
    'INSERT INTO resources (id, name) VALUES ($1, $2) RETURNING *',
    [id, name],
  );
}

async function insertService(
  client,
  {
    id = SERVICE_ID,
    slug = 'vaza',
    title = 'Объёмная трендовая ваза',
    kind = 'workshop',
    duration = 150,
    capacityMin = 1,
    capacityMax = 8,
    bufferBefore = 30,
    bufferAfter = 30,
    price = '3500.00',
    requiresAddress = false,
    active = true,
    archivedAt = null,
    version = 1,
  } = {},
) {
  return client.query(
    `INSERT INTO services (
       id, slug, title, kind, duration_min, capacity_min, capacity_max,
       buffer_before_min, buffer_after_min, price, requires_address, active,
       archived_at, version
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     RETURNING *`,
    [
      id,
      slug,
      title,
      kind,
      duration,
      capacityMin,
      capacityMax,
      bufferBefore,
      bufferAfter,
      price,
      requiresAddress,
      active,
      archivedAt,
      version,
    ],
  );
}

async function linkService(client, serviceId = SERVICE_ID, resourceId = RESOURCE_ID) {
  return client.query(
    'INSERT INTO service_resources (service_id, resource_id) VALUES ($1, $2)',
    [serviceId, resourceId],
  );
}

test('btree_gist установлен, интервальный индекс блокировок создан', async () => {
  await resetAndMigrate(pool);

  const extension = await pool.query(
    "SELECT 1 FROM pg_extension WHERE extname = 'btree_gist'",
  );
  assert.equal(extension.rowCount, 1);

  const indexes = await pool.query(
    "SELECT indexname FROM pg_indexes WHERE tablename = 'calendar_blocks'",
  );
  assert.ok(
    indexes.rows.some((row) => row.indexname === 'calendar_blocks_interval_idx'),
    'нужен GiST-индекс по интервалу блокировки',
  );
});

test('ресурс, услуга и связь создаются; маппинг сохраняет версию и флаги', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertResource(client);
    await insertService(client, { requiresAddress: true });
    await linkService(client);
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');

    await client.query(
      `UPDATE services
         SET version = 5, active = false, archived_at = now(), requires_address = true
       WHERE id = $1`,
      [SERVICE_ID],
    );

    const { rows } = await client.query('SELECT * FROM services WHERE id = $1', [SERVICE_ID]);
    const service = mapService(rows[0]);

    assert.equal(service.version, 5);
    assert.equal(service.active, false);
    assert.equal(service.requiresAddress, true);
    assert.ok(service.archivedAt, 'дата архивации должна сохраниться');
    assert.equal(service.durationMin, 150);
    assert.equal(service.capacityMax, 8);
  });
});

test('услуга без ресурса отклоняется при проверке отложенного ограничения', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertService(client);
    await assert.rejects(
      () => client.query('SET CONSTRAINTS ALL IMMEDIATE'),
      /должна быть связана хотя бы с одним ресурсом/,
    );
  });
});

test('удаление последней связи услуги с ресурсом отклоняется', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertResource(client);
    await insertService(client);
    await linkService(client);
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');

    await assert.rejects(
      () => client.query('DELETE FROM service_resources WHERE service_id = $1', [SERVICE_ID]),
      /должна быть связана хотя бы с одним ресурсом/,
    );
  });
});

test('TRUNCATE service_resources отклоняется', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertResource(client);
    await insertService(client);
    await linkService(client);
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');

    await assert.rejects(
      () => client.query('TRUNCATE service_resources'),
      /TRUNCATE запрещён/,
    );
  });
});

test('check-ограничения услуг не пропускают отрицательные правила', async () => {
  await resetAndMigrate(pool);

  const cases = [
    [{ duration: 0 }, /services_duration_positive/],
    [{ capacityMin: 0 }, /services_capacity_valid/],
    [{ capacityMin: 4, capacityMax: 3 }, /services_capacity_valid/],
    [{ bufferBefore: -1 }, /services_buffers_nonnegative/],
    [{ bufferAfter: -1 }, /services_buffers_nonnegative/],
    [{ price: '-0.01' }, /services_price_nonnegative/],
    [{ kind: 'other' }, /services_kind_valid/],
    [{ slug: 'Vaza!' }, /services_slug_format/],
    [{ active: true, archivedAt: new Date() }, /services_archived_inactive/],
  ];

  for (const [overrides, pattern] of cases) {
    await withRollback(pool, async (client) => {
      await assert.rejects(() => insertService(client, overrides), pattern);
    });
  }
});

test('граничные значения услуг и примыкающие рабочие окна допустимы', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertResource(client);
    await insertService(client, {
      duration: 1,
      capacityMin: 1,
      capacityMax: 1,
      bufferBefore: 0,
      bufferAfter: 0,
      price: '0.00',
    });
    await linkService(client);
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');

    const { rowCount } = await client.query(
      `INSERT INTO working_hours (resource_id, day_of_week, opens_at, closes_at)
       SELECT $1, 1, w.opens_at::time, w.closes_at::time
         FROM (VALUES ('11:00', '18:00'), ('18:00', '19:00')) AS w(opens_at, closes_at)`,
      [RESOURCE_ID],
    );
    assert.equal(rowCount, 2, 'БД принимает граничные значения и примыкающие окна');
  });
});

test('остальные check- и unique-ограничения правил срабатывают', async () => {
  await resetAndMigrate(pool);

  const directCases = [
    [
      `INSERT INTO resources (name) VALUES (' ')`,
      /resources_name_not_blank/,
    ],
    [
      `INSERT INTO settings (key, value, updated_by)
       VALUES ('Bad Key', '{}'::jsonb, 'owner')`,
      /settings_key_format/,
    ],
    [
      `INSERT INTO settings (key, value, version, updated_by)
       VALUES ('booking.window', '{}'::jsonb, 0, 'owner')`,
      /settings_version_positive/,
    ],
    [
      `INSERT INTO settings (key, value, updated_by)
       VALUES ('booking.window', '{}'::jsonb, ' ')`,
      /settings_updated_by_not_blank/,
    ],
  ];

  for (const [sql, pattern] of directCases) {
    await withRollback(pool, async (client) => {
      await assert.rejects(() => client.query(sql), pattern);
    });
  }

  await withRollback(pool, async (client) => {
    await insertResource(client);
    await assert.rejects(
      () =>
        client.query(
          `INSERT INTO calendar_blocks (resource_id, starts_at, ends_at, kind, created_by)
           VALUES ($1, '2026-12-31T20:00:00Z', '2027-01-01T20:00:00Z', 'day_off', ' ')`,
          [RESOURCE_ID],
        ),
      /calendar_blocks_created_by_not_blank/,
    );
  });

  await withRollback(pool, async (client) => {
    await assert.rejects(() => insertService(client, { title: ' ' }), /services_title_not_blank/);
  });

  await withRollback(pool, async (client) => {
    await assert.rejects(() => insertService(client, { version: 0 }), /services_version_positive/);
  });

  await withRollback(pool, async (client) => {
    await client.query(
      `INSERT INTO settings (key, value, updated_by)
       VALUES ('booking.window', '{}'::jsonb, 'owner')`,
    );
    await assert.rejects(
      () =>
        client.query(
          `INSERT INTO settings_versions (key, value, version, changed_by)
           VALUES ('booking.window', '{}'::jsonb, 0, 'owner')`,
        ),
      /settings_versions_version_positive/,
    );
  });

  await withRollback(pool, async (client) => {
    await client.query(
      `INSERT INTO settings (key, value, updated_by)
       VALUES ('booking.window', '{}'::jsonb, 'owner')`,
    );
    await assert.rejects(
      () =>
        client.query(
          `INSERT INTO settings_versions (key, value, version, changed_by)
           VALUES ('booking.window', '{}'::jsonb, 1, ' ')`,
        ),
      /settings_versions_changed_by_not_blank/,
    );
  });

  await withRollback(pool, async (client) => {
    await client.query(
      `INSERT INTO settings (key, value, updated_by)
       VALUES ('booking.window', '{}'::jsonb, 'owner')`,
    );
    await client.query(
      `INSERT INTO settings_versions (key, value, version, changed_by)
       VALUES ('booking.window', '{}'::jsonb, 1, 'owner')`,
    );
    await assert.rejects(
      () =>
        client.query(
          `INSERT INTO settings_versions (key, value, version, changed_by)
           VALUES ('booking.window', '{}'::jsonb, 1, 'owner')`,
        ),
      /settings_versions_unique|duplicate key/,
    );
  });
});

test('slug услуги уникален, пара услуга-ресурс уникальна', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertResource(client);
    await insertService(client);
    await assert.rejects(
      () => insertService(client, { id: '33333333-3333-3333-3333-333333333333' }),
      /services_slug_unique|duplicate key/,
    );
  });

  await withRollback(pool, async (client) => {
    await insertResource(client);
    await insertService(client);
    await linkService(client);
    await assert.rejects(() => linkService(client), /service_resources_pkey|duplicate key/);
  });
});

test('связанные ресурс и услуга не удаляются каскадом', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await insertResource(client);
    await insertService(client);
    await linkService(client);
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');

    await assert.rejects(
      () => client.query('DELETE FROM resources WHERE id = $1', [RESOURCE_ID]),
      /violates foreign key/,
    );
  });

  await withRollback(pool, async (client) => {
    await insertResource(client);
    await insertService(client);
    await linkService(client);
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');

    await assert.rejects(
      () => client.query('DELETE FROM services WHERE id = $1', [SERVICE_ID]),
      /violates foreign key/,
    );
  });
});

test('рабочие часы: порядок, день недели и уникальность окна', async () => {
  await resetAndMigrate(pool);

  const insert = (client, { day = 1, opens = '11:00', closes = '18:00' } = {}) =>
    client.query(
      `INSERT INTO working_hours (resource_id, day_of_week, opens_at, closes_at)
       VALUES ($1, $2, $3, $4)`,
      [RESOURCE_ID, day, opens, closes],
    );

  for (const [overrides, pattern] of [
    [{ closes: '11:00' }, /working_hours_window_order/],
    [{ day: 0 }, /working_hours_day_range/],
    [{ day: 8 }, /working_hours_day_range/],
  ]) {
    await withRollback(pool, async (client) => {
      await insertResource(client);
      await assert.rejects(() => insert(client, overrides), pattern);
    });
  }

  await withRollback(pool, async (client) => {
    await insertResource(client);
    await insert(client);
    await assert.rejects(() => insert(client), /working_hours_window_unique|duplicate key/);
  });
});

test('блокировка: интервал и вид проверяются, ресурс обязателен', async () => {
  await resetAndMigrate(pool);

  const insert = (client, { starts = '2026-12-31T20:00:00Z', ends = '2027-01-01T20:00:00Z', kind = 'day_off' } = {}) =>
    client.query(
      `INSERT INTO calendar_blocks (resource_id, starts_at, ends_at, kind, created_by)
       VALUES ($1, $2, $3, $4, 'owner')`,
      [RESOURCE_ID, starts, ends, kind],
    );

  for (const [overrides, pattern] of [
    [{ ends: '2026-12-31T20:00:00Z' }, /calendar_blocks_interval_order/],
    [{ kind: 'holiday' }, /calendar_blocks_kind_valid/],
  ]) {
    await withRollback(pool, async (client) => {
      await insertResource(client);
      await assert.rejects(() => insert(client, overrides), pattern);
    });
  }

  await withRollback(pool, async (client) => {
    await assert.rejects(
      () => insert(client),
      /violates foreign key/,
      'блокировка без ресурса не должна сохраняться',
    );
  });
});

test('настройки версионируются, старое значение уходит в историю', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await client.query(
      `INSERT INTO settings (key, value, version, updated_by)
       VALUES ('booking.start_window', '{"from":"11:00","to":"18:00"}', 1, 'owner')`,
    );
    await client.query(
      `UPDATE settings
          SET value = '{"from":"10:00","to":"18:00"}', version = 2, updated_by = 'owner'
        WHERE key = 'booking.start_window'`,
    );

    const current = await client.query(
      "SELECT value, version FROM settings WHERE key = 'booking.start_window'",
    );
    assert.deepEqual(current.rows[0].value, { from: '10:00', to: '18:00' });
    assert.equal(current.rows[0].version, 2);

    const history = await client.query(
      "SELECT value, version, changed_by FROM settings_versions WHERE key = 'booking.start_window'",
    );
    assert.equal(history.rowCount, 1);
    assert.deepEqual(history.rows[0].value, { from: '11:00', to: '18:00' });
    assert.equal(history.rows[0].version, 1);
    assert.equal(history.rows[0].changed_by, 'owner');

    await assert.rejects(
      () =>
        client.query(
          `UPDATE settings SET value = '{}'::jsonb, version = 2
            WHERE key = 'booking.start_window'`,
        ),
      /settings\.version должен возрастать/,
    );
  });
});

test('settings.updated_at отражает время изменения, история — предыдущее', async () => {
  await resetAndMigrate(pool);

  await withTransaction(pool, (client) =>
    client.query(
      `INSERT INTO settings (key, value, version, updated_by)
       VALUES ('booking.updated', '{"v":1}'::jsonb, 1, 'owner')`,
    ),
  );

  await new Promise((resolve) => setTimeout(resolve, 10));

  await withTransaction(pool, (client) =>
    client.query(
      `UPDATE settings
          SET value = '{"v":2}'::jsonb, version = 2, updated_by = 'owner'
        WHERE key = 'booking.updated'`,
    ),
  );

  const current = await pool.query(
    "SELECT created_at, updated_at FROM settings WHERE key = 'booking.updated'",
  );
  assert.ok(
    new Date(current.rows[0].updated_at) > new Date(current.rows[0].created_at),
    'updated_at должен обновляться при изменении',
  );

  const history = await pool.query(
    "SELECT changed_at FROM settings_versions WHERE key = 'booking.updated'",
  );
  assert.equal(
    new Date(history.rows[0].changed_at).toISOString(),
    new Date(current.rows[0].created_at).toISOString(),
    'история хранит время предыдущей версии',
  );

  await pool.query("DELETE FROM settings_versions WHERE key = 'booking.updated'");
  await pool.query("DELETE FROM settings WHERE key = 'booking.updated'");
});

test('appendAudit пишет в транзакции и откатывается вместе с изменением', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    const event = await appendAudit(client, {
      actor: 'owner',
      source: 'admin_ui',
      action: 'update_service',
      entityType: 'service',
      entityId: SERVICE_ID,
      before: { duration_min: 120 },
      after: { duration_min: 150 },
    });

    assert.equal(event.source, 'admin_ui');
    assert.deepEqual(event.before, { durationMin: 120 });
    assert.deepEqual(event.after, { durationMin: 150 });

    const { rows } = await client.query('SELECT count(*)::int AS n FROM audit_events');
    assert.equal(rows[0].n, 1);
  });

  const { rows } = await pool.query('SELECT count(*)::int AS n FROM audit_events');
  assert.equal(rows[0].n, 0, 'аудит не должен пережить откат транзакции');
});

test('audit_events нельзя обновить, удалить или очистить', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await appendAudit(client, {
      source: 'system',
      action: 'create',
      entityType: 'service',
    });
    await assert.rejects(
      () => client.query("UPDATE audit_events SET action = 'tampered'"),
      /append-only/,
    );
  });

  await withRollback(pool, async (client) => {
    await appendAudit(client, {
      source: 'system',
      action: 'create',
      entityType: 'service',
    });
    await assert.rejects(() => client.query('DELETE FROM audit_events'), /append-only/);
  });

  await withRollback(pool, async (client) => {
    await appendAudit(client, {
      source: 'system',
      action: 'create',
      entityType: 'service',
    });
    await assert.rejects(() => client.query('TRUNCATE audit_events'), /append-only/);
  });
});

test('audit_events проверяет источник и обязательные поля', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await assert.rejects(
      () =>
        client.query(
          `INSERT INTO audit_events (actor, source, action, entity_type)
           VALUES ('owner', 'web', 'update', 'service')`,
        ),
      /audit_events_source_valid/,
    );
  });

  await withRollback(pool, async (client) => {
    await assert.rejects(
      () =>
        client.query(
          `INSERT INTO audit_events (actor, source, action, entity_type)
           VALUES ('', 'system', 'update', 'service')`,
        ),
      /audit_events_actor_not_blank/,
    );
  });

  await withRollback(pool, async (client) => {
    await assert.rejects(
      () =>
        client.query(
          `INSERT INTO audit_events (actor, source, action, entity_type)
           VALUES ('owner', 'system', ' ', 'service')`,
        ),
      /audit_events_action_not_blank/,
    );
  });

  await withRollback(pool, async (client) => {
    await assert.rejects(
      () =>
        client.query(
          `INSERT INTO audit_events (actor, source, action, entity_type)
           VALUES ('owner', 'system', 'update', ' ')`,
        ),
      /audit_events_entity_type_not_blank/,
    );
  });
});
