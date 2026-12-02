// Integration-проверки append-only аудита и маскирования (US-05/T-01):
// миграция, связность с изменением, запрет правки, whitelist, маскирование,
// хеш ввода и минимальные метрики.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { appendAudit, hashAuditInput } from '../src/db/audit.js';
import { withTransaction } from '../src/db/pool.js';
import { getAuditStats } from '../src/services/audit.js';
import { createTestPool, resetAndMigrate, withRollback } from './helpers/db.js';

const pool = createTestPool();

after(async () => {
  await pool.end();
});

async function insertResource(client, name = 'Мастерская') {
  const { rows } = await client.query(
    'INSERT INTO resources (name) VALUES ($1) RETURNING *',
    [name],
  );
  return rows[0];
}

async function count(table) {
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${table}`);
  return rows[0].n;
}

test('миграция добавляет поля аудита, не снимая append-only', async () => {
  await resetAndMigrate(pool);

  const columns = await pool.query(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_name = 'audit_events'`,
  );
  const names = new Set(columns.rows.map((row) => row.column_name));
  for (const name of ['source', 'before', 'after', 'channel', 'context', 'input_hash', 'confirmed_by']) {
    assert.ok(names.has(name), `нет колонки ${name}`);
  }

  const triggers = await pool.query(
    `SELECT tgname FROM pg_trigger
      WHERE tgrelid = 'audit_events'::regclass AND NOT tgisinternal
      ORDER BY tgname`,
  );
  assert.deepEqual(
    triggers.rows.map((row) => row.tgname),
    ['audit_events_append_only', 'audit_events_no_truncate'],
    'append-only триггеры должны сохраниться',
  );

  // Старая версия приложения вставляет аудит без новых колонок: они nullable.
  await withRollback(pool, async (client) => {
    const { rows } = await client.query(
      `INSERT INTO audit_events (actor, source, action, entity_type)
       VALUES ('owner', 'system', 'legacy.create', 'service')
       RETURNING channel, context, input_hash, confirmed_by`,
    );
    assert.deepEqual(rows[0], {
      channel: null,
      context: null,
      input_hash: null,
      confirmed_by: null,
    });
  });
});

test('audit_events проверяет канал, input_hash и тип context', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await assert.rejects(
      () =>
        client.query(
          `INSERT INTO audit_events (actor, source, channel, action, entity_type)
           VALUES ('owner', 'system', 'web', 'update', 'service')`,
        ),
      /audit_events_channel_valid/,
    );
  });

  await withRollback(pool, async (client) => {
    await assert.rejects(
      () =>
        client.query(
          `INSERT INTO audit_events (actor, source, input_hash, action, entity_type)
           VALUES ('owner', 'system', 'raw input', 'update', 'service')`,
        ),
      /audit_events_input_hash_format/,
    );
  });

  await withRollback(pool, async (client) => {
    await assert.rejects(
      () =>
        client.query(
          `INSERT INTO audit_events (actor, source, context, action, entity_type)
           VALUES ('owner', 'system', '[]'::jsonb, 'update', 'service')`,
        ),
      /audit_events_context_object/,
    );
  });

  await withRollback(pool, async (client) => {
    await assert.rejects(
      () =>
        client.query(
          `INSERT INTO audit_events (actor, source, action, entity_type)
           VALUES ('admin-1', 'ai', 'update', 'service')`,
        ),
      /audit_events_ai_requires_input_hash/,
    );
  });
});

test('аудит и изменение откатываются вместе', async () => {
  await resetAndMigrate(pool);

  await assert.rejects(
    () =>
      withTransaction(pool, async (client) => {
        const resource = await insertResource(client);
        await appendAudit(client, {
          source: 'system',
          action: 'resource.create',
          entityType: 'resource',
          entityId: resource.id,
          after: { id: resource.id, name: resource.name, active: true },
        });
        throw new Error('сбой после аудита');
      }),
    /сбой после аудита/,
  );

  assert.equal(await count('resources'), 0, 'изменение откатилось');
  assert.equal(await count('audit_events'), 0, 'аудит откатился вместе с изменением');
});

test('appendAudit не работает с клиентом вне транзакции', async () => {
  await resetAndMigrate(pool);

  const client = await pool.connect();
  try {
    await assert.rejects(
      () =>
        appendAudit(client, {
          source: 'system',
          action: 'resource.create',
          entityType: 'resource',
        }),
      /нужен клиент из withTransaction/,
    );
  } finally {
    client.release();
  }

  await withTransaction(pool, (client) =>
    appendAudit(client, {
      source: 'system',
      action: 'resource.create',
      entityType: 'resource',
    }),
  );
  assert.equal(await count('audit_events'), 1);
});

test('клиент, сохранённый после withTransaction, не пишет аудит', async () => {
  await resetAndMigrate(pool);

  let saved;
  await withTransaction(pool, async (client) => {
    saved = client;
    await client.query('SELECT 1');
  });

  await assert.rejects(
    () =>
      appendAudit(saved, {
        source: 'system',
        action: 'resource.create',
        entityType: 'resource',
      }),
    /нужен клиент из withTransaction/,
  );
  assert.equal(await count('audit_events'), 0);
});

test('аудит нельзя обновить или удалить', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await appendAudit(client, {
      source: 'system',
      action: 'resource.create',
      entityType: 'resource',
    });
    await assert.rejects(
      () => client.query("UPDATE audit_events SET channel = 'admin_ui'"),
      /append-only/,
    );
  });

  await withRollback(pool, async (client) => {
    await appendAudit(client, {
      source: 'system',
      action: 'resource.create',
      entityType: 'resource',
    });
    await assert.rejects(() => client.query('DELETE FROM audit_events'), /append-only/);
  });
});

test('маскирование контактов и новые поля сохраняются в БД', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    const inputHash = hashAuditInput('текст клиента с +7 908 540-38-88');
    const event = await appendAudit(client, {
      source: 'ai',
      actor: 'admin-1',
      channel: 'max_text',
      action: 'service.update',
      entityType: 'service',
      entityId: '22222222-2222-2222-2222-222222222222',
      before: { title: 'Звонить +7 (908) 540-38-88' },
      after: { title: 'Почта anna@example.ru, тел. 8 908 540-38-88' },
      context: { intent: 'update_service', result: 'confirmed' },
      inputHash,
      confirmedBy: 'admin-1',
    });

    assert.deepEqual(event.before, { title: 'Звонить +7 *** ** 88' });
    assert.deepEqual(event.after, { title: 'Почта a***@example.ru, тел. +7 *** ** 88' });
    assert.equal(event.channel, 'max_text');
    assert.equal(event.inputHash, inputHash);
    assert.equal(event.confirmedBy, 'admin-1');
    assert.deepEqual(event.context, { intent: 'update_service', result: 'confirmed' });

    const { rows } = await client.query('SELECT * FROM audit_events');
    const stored = JSON.stringify(rows[0]);
    assert.ok(!stored.includes('540-38-88'), 'сырой телефон не попал в БД');
    assert.ok(!stored.includes('anna@'), 'сырой e-mail не попал в БД');
  });
});

test('неизвестные и ПДн-поля не проходят в аудит', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await assert.rejects(
      () =>
        appendAudit(client, {
          source: 'system',
          action: 'request.update',
          entityType: 'request',
          after: { clientName: 'Анна', status: 'confirmed' },
        }),
      /не разрешено для сущности request/,
    );

    const { rows } = await client.query('SELECT count(*)::int AS n FROM audit_events');
    assert.equal(rows[0].n, 0, 'отклонённое событие не записывается');
  });

  await withRollback(pool, async (client) => {
    await assert.rejects(
      () =>
        appendAudit(client, {
          source: 'system',
          action: 'request.update',
          entityType: 'request',
          after: { contactValue: '+7 (908) 540-38-88' },
        }),
      /contactValue/,
    );
  });
});

test('метрики аудита: количество событий и доля источников', async () => {
  await resetAndMigrate(pool);

  await withTransaction(pool, async (client) => {
    await appendAudit(client, {
      source: 'system',
      action: 'resource.create',
      entityType: 'resource',
    });
    await appendAudit(client, {
      source: 'system',
      action: 'resource.create',
      entityType: 'resource',
    });
    await appendAudit(client, {
      actor: 'owner',
      source: 'admin_ui',
      channel: 'admin_ui',
      action: 'service.update',
      entityType: 'service',
    });
  });

  const stats = await getAuditStats(pool);
  assert.equal(stats.total, 3);
  assert.deepEqual(stats.bySource, [
    { source: 'admin_ui', events: 1, sharePercent: 33.33 },
    { source: 'system', events: 2, sharePercent: 66.67 },
  ]);

  const empty = await getAuditStats(pool, {
    from: new Date(Date.now() + 60 * 60 * 1000),
  });
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.bySource, []);

  await assert.rejects(
    () =>
      getAuditStats(pool, {
        from: new Date('2026-12-03T00:00:00Z'),
        to: new Date('2026-12-02T00:00:00Z'),
      }),
    /from должен быть раньше to/,
  );
});
