// US-24/T-02: политика хранения, dry-run, батчи, активные заявки,
// append-only аудит и отчёт без ПДн.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { collectMetrics, renderPrometheus } from '../src/services/metrics.js';
import {
  DEFAULT_RETENTION_BATCH_SIZE,
  RETENTION_LOCK_KEY,
  runRetention,
} from '../src/services/retention.js';
import { withTransaction } from '../src/db/pool.js';
import { createTestPool, resetAndMigrate } from './helpers/db.js';

const pool = createTestPool();
const NOW = new Date('2026-12-06T12:00:00Z');
const CONSENT_VERSION = '2026-11-29';

after(async () => {
  await pool.end();
});

function monthsAgo(months) {
  const date = new Date(NOW);
  date.setUTCMonth(date.getUTCMonth() - months);
  return date;
}

function daysAgo(days) {
  return new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);
}

async function insertRequest({
  status = 'completed',
  clientName = 'Анна',
  contactValue = '+79085403888',
  comment = 'Хотим впервые',
  address = null,
  desiredStartAt = null,
  updatedAt = monthsAgo(13),
} = {}) {
  const { rows } = await pool.query(
    `INSERT INTO requests (
       source, form_type, status, client_name, contact_type, contact_value,
       comment, address, payload, consent_version, desired_start_at, updated_at
     ) VALUES ('site', 'booking', $1, $2, 'phone', $3, $4, $5, $6::jsonb, $7, $8, $9)
     RETURNING id`,
    [
      status,
      clientName,
      contactValue,
      comment,
      address,
      JSON.stringify({ workshop: 'Гончарный круг' }),
      CONSENT_VERSION,
      desiredStartAt,
      updatedAt,
    ],
  );
  return rows[0].id;
}

async function insertAudit(createdAt, action = 'request.create') {
  const { rows } = await pool.query(
    `INSERT INTO audit_events (actor, source, action, entity_type, created_at)
     VALUES ('system', 'system', $1, 'request', $2)
     RETURNING id`,
    [action, createdAt],
  );
  return rows[0].id;
}

async function insertKey(requestId, key, expiresAt) {
  await pool.query(
    `INSERT INTO idempotency_keys (
       scope, key, request_id, request_hash, expires_at, created_at
     ) VALUES ('requests.create', $1, $2, 'hash', $3, $4)`,
    [key, requestId, expiresAt, new Date(expiresAt.getTime() - 60_000)],
  );
}

// Сцена под брони: ресурс, услуга, связь. Заявка создаётся на каждую бронь.
// Услуга и связь создаются в одной транзакции: отложенный триггер
// services_resource_required проверяется на COMMIT.
async function insertBookingScene() {
  await withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO resources (id, name)
       VALUES ('11111111-1111-1111-1111-111111111111', 'Мастерская')`,
    );
    await client.query(
      `INSERT INTO services (id, slug, title, kind, duration_min, capacity_max)
       VALUES ('22222222-2222-2222-2222-222222222222', 'service-test', 'Мастер-класс', 'workshop', 120, 8)`,
    );
    await client.query(
      `INSERT INTO service_resources (service_id, resource_id)
       VALUES ('22222222-2222-2222-2222-222222222222', '11111111-1111-1111-1111-111111111111')`,
    );
  });
}

async function insertBooking({
  status = 'completed',
  address = 'Маяковского 47а',
  endsAt = monthsAgo(13),
  updatedAt = monthsAgo(13),
} = {}) {
  const requestId = await insertRequest({ status: 'confirmed', updatedAt });
  const startsAt = new Date(endsAt.getTime() - 120 * 60_000);
  const { rows } = await pool.query(
    `INSERT INTO bookings (
       request_id, resource_id, service_id, starts_at, ends_at,
       occupied_starts_at, occupied_ends_at, duration_min, status,
       created_by, address, updated_at
     ) VALUES (
       $1, '11111111-1111-1111-1111-111111111111',
       '22222222-2222-2222-2222-222222222222', $2, $3,
       $2, $3, 120, $4,
       'admin', $5, $6
     )
     RETURNING id`,
    [requestId, startsAt, endsAt, status, address, updatedAt],
  );
  return rows[0].id;
}

function typeReport(summary, dataType) {
  return summary.types.find((item) => item.dataType === dataType);
}

test('dry-run считает кандидатов и ничего не меняет', async () => {
  await resetAndMigrate(pool);
  const requestId = await insertRequest();
  const activeId = await insertRequest({ status: 'new', clientName: 'Иван' });
  const recentId = await insertRequest({ updatedAt: daysAgo(1), clientName: 'Мария' });
  await insertAudit(monthsAgo(13));
  await insertAudit(daysAgo(1));
  await insertKey(requestId, 'old-key', daysAgo(1));
  await insertKey(requestId, 'live-key', new Date(NOW.getTime() + 60_000));

  const summary = await runRetention(pool, { now: NOW, dryRun: true, batchSize: 2 });
  assert.equal(summary.status, 'ok');
  assert.equal(summary.dryRun, true);

  const requests = typeReport(summary, 'requests');
  assert.equal(requests.matched, 1);
  assert.equal(requests.affected, 0);
  assert.equal(requests.skippedActive, 1, 'старая new не удаляется');

  const audit = typeReport(summary, 'audit_events');
  assert.equal(audit.matched, 1);
  assert.equal(audit.affected, 0);

  const keys = typeReport(summary, 'idempotency_keys');
  assert.equal(keys.matched, 1);
  assert.equal(keys.affected, 0);

  const bookings = typeReport(summary, 'bookings');
  assert.equal(bookings.action, 'anonymize');
  assert.equal(bookings.matched, 0, 'броней в сцене нет');
  assert.equal(typeReport(summary, 'logs').handler, 'external');
  assert.equal(typeReport(summary, 'backups').handler, 'external');
  assert.equal(typeReport(summary, 'consent_versions').action, 'keep');

  const rows = await pool.query('SELECT id, client_name, contact_value, comment FROM requests');
  const byId = new Map(rows.rows.map((row) => [row.id, row]));
  assert.deepEqual(byId.get(requestId), {
    id: requestId,
    client_name: 'Анна',
    contact_value: '+79085403888',
    comment: 'Хотим впервые',
  });
  assert.equal(byId.get(activeId).client_name, 'Иван');
  assert.equal(byId.get(recentId).client_name, 'Мария');
  const auditCount = await pool.query('SELECT count(*)::int AS n FROM audit_events');
  assert.equal(auditCount.rows[0].n, 2);
  const keyCount = await pool.query('SELECT count(*)::int AS n FROM idempotency_keys');
  assert.equal(keyCount.rows[0].n, 2);

  const state = await pool.query('SELECT count(*)::int AS n FROM retention_state');
  assert.equal(state.rows[0].n, 0, 'dry-run не перетирает состояние последнего apply');

  const metrics = await collectMetrics(pool, { now: NOW });
  assert.equal(metrics.retention, null, 'без apply состояние недоступно');
});

test('apply обезличивает только финальные старые заявки, повтор идемпотентен', async () => {
  await resetAndMigrate(pool);
  const oldId = await insertRequest({ address: 'Маяковского 47а' });
  const activeId = await insertRequest({ status: 'new', clientName: 'Иван' });
  const recentId = await insertRequest({ updatedAt: daysAgo(1), clientName: 'Мария' });
  const futureEventId = await insertRequest({
    desiredStartAt: new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000),
  });
  await insertKey(oldId, 'old-key', daysAgo(1));
  await insertKey(oldId, 'live-key', new Date(NOW.getTime() + 60_000));
  const before = await pool.query(
    'SELECT number, status, consent_version FROM requests WHERE id = $1',
    [oldId],
  );
  await pool.query(
    `INSERT INTO request_status_history (request_id, to_status, actor, source)
     VALUES ($1, 'new', 'client', 'site')`,
    [oldId],
  );

  const summary = await runRetention(pool, { now: NOW, dryRun: false, batchSize: 1 });
  assert.equal(summary.status, 'ok');
  assert.equal(summary.dryRun, false);
  assert.equal(summary.totals.affected, 2, 'заявка + истёкший ключ');
  assert.equal(summary.totals.anonymized, 1);

  const anonymized = await pool.query(
    `SELECT client_name, contact_value, comment, address, payload, version
       FROM requests WHERE id = $1`,
    [oldId],
  );
  assert.equal(anonymized.rows[0].client_name, 'Анонимизировано');
  assert.equal(anonymized.rows[0].contact_value, '—');
  assert.equal(anonymized.rows[0].comment, null);
  assert.equal(anonymized.rows[0].address, null);
  assert.deepEqual(anonymized.rows[0].payload, {});
  assert.equal(anonymized.rows[0].version, 2);

  const kept = await pool.query(
    'SELECT number, status, consent_version FROM requests WHERE id = $1',
    [oldId],
  );
  assert.deepEqual(kept.rows[0], before.rows[0], 'номер, статус и версия согласия сохранены');
  const history = await pool.query(
    'SELECT count(*)::int AS n FROM request_status_history WHERE request_id = $1',
    [oldId],
  );
  assert.equal(history.rows[0].n, 1, 'история статусов сохранена');

  for (const id of [activeId, recentId, futureEventId]) {
    const row = await pool.query('SELECT client_name, contact_value FROM requests WHERE id = $1', [id]);
    assert.notEqual(row.rows[0].client_name, 'Анонимизировано');
    assert.notEqual(row.rows[0].contact_value, '—');
  }

  const audit = await pool.query(
    "SELECT action, entity_id FROM audit_events WHERE action = 'request.anonymize'",
  );
  assert.equal(audit.rows.length, 1);
  assert.equal(audit.rows[0].entity_id, oldId);

  const keys = await pool.query('SELECT key FROM idempotency_keys ORDER BY key');
  assert.deepEqual(keys.rows.map((row) => row.key), ['live-key']);

  // Dry-run после apply не должен стирать состояние реального запуска.
  const appliedState = await pool.query(
    'SELECT status, report FROM retention_state WHERE id = 1',
  );
  assert.equal(appliedState.rows[0].status, 'ok');
  assert.equal(appliedState.rows[0].report.totals.affected, 2);

  await runRetention(pool, { now: NOW, dryRun: true, batchSize: 1 });
  const afterDry = await pool.query(
    'SELECT status, report FROM retention_state WHERE id = 1',
  );
  assert.deepEqual(afterDry.rows[0], appliedState.rows[0], 'dry-run не меняет состояние');

  // Повтор: старая заявка уже не подходит по updated_at, ключ удалён.
  const second = await runRetention(pool, { now: NOW, dryRun: false, batchSize: 1 });
  assert.equal(second.totals.affected, 0);

  const json = JSON.stringify(summary);
  for (const pii of [
    'Анна', 'Иван', 'Мария', '+79085403888', '9085403888',
    'Хотим впервые', 'Маяковского',
  ]) {
    assert.equal(json.includes(pii), false, `ПДн в отчёте: ${pii}`);
  }
});

test('граница срока: ровно 12 месяцев не трогаем, на секунду старше — да', async () => {
  await resetAndMigrate(pool);
  const exactId = await insertRequest({ updatedAt: monthsAgo(12) });
  const olderId = await insertRequest({
    updatedAt: new Date(monthsAgo(12).getTime() - 1000),
  });

  const summary = await runRetention(pool, {
    now: NOW,
    dryRun: false,
    batchSize: 10,
    types: ['requests'],
  });
  assert.equal(typeReport(summary, 'requests').affected, 1);

  const exact = await pool.query('SELECT client_name FROM requests WHERE id = $1', [exactId]);
  const older = await pool.query('SELECT client_name FROM requests WHERE id = $1', [olderId]);
  assert.equal(exact.rows[0].client_name, 'Анна');
  assert.equal(older.rows[0].client_name, 'Анонимизировано');
});

test('пачки: несколько заявок обрабатываются за несколько коммитов', async () => {
  await resetAndMigrate(pool);
  for (let index = 0; index < 3; index += 1) {
    await insertRequest({ clientName: `Клиент${index}` });
  }

  const summary = await runRetention(pool, {
    now: NOW,
    dryRun: false,
    batchSize: 2,
    types: ['requests'],
  });
  const report = typeReport(summary, 'requests');
  assert.equal(report.affected, 3);
  assert.equal(report.batches, 2);
});

test('bookings: dry-run считает старые финальные брони с адресом', async () => {
  await resetAndMigrate(pool);
  await insertBookingScene();
  await insertBooking();
  await insertBooking({ address: null });
  await insertBooking({ status: 'pending' });
  await insertBooking({ status: 'confirmed' });
  await insertBooking({ updatedAt: daysAgo(1) });
  await insertBooking({ endsAt: new Date(NOW.getTime() + 30 * 24 * 60_000) });

  const summary = await runRetention(pool, {
    now: NOW,
    dryRun: true,
    types: ['bookings'],
  });
  const report = typeReport(summary, 'bookings');
  assert.equal(report.action, 'anonymize');
  assert.equal(report.matched, 1, 'только старая финальная бронь с адресом');
  assert.equal(report.affected, 0);
  assert.equal(report.skippedActive, 2, 'старые pending и confirmed не обезличиваются');

  const rows = await pool.query('SELECT address FROM bookings WHERE address IS NOT NULL');
  assert.equal(rows.rows.length, 5, 'dry-run ничего не меняет');
});

test('bookings: apply стирает адрес, повтор идемпотентен, аудит без ПДн', async () => {
  await resetAndMigrate(pool);
  await insertBookingScene();
  const oldId = await insertBooking();
  const noAddressId = await insertBooking({ address: null });
  const activeId = await insertBooking({ status: 'pending' });
  const confirmedId = await insertBooking({ status: 'confirmed' });
  const recentId = await insertBooking({ updatedAt: daysAgo(1) });
  const futureId = await insertBooking({
    endsAt: new Date(NOW.getTime() + 30 * 24 * 60_000),
  });

  const summary = await runRetention(pool, {
    now: NOW,
    dryRun: false,
    batchSize: 1,
    types: ['bookings'],
  });
  const report = typeReport(summary, 'bookings');
  assert.equal(report.matched, 1);
  assert.equal(report.affected, 1);
  assert.equal(report.batches, 1);

  const anonymized = await pool.query(
    'SELECT address, status, version FROM bookings WHERE id = $1',
    [oldId],
  );
  assert.equal(anonymized.rows[0].address, null);
  assert.equal(anonymized.rows[0].status, 'completed', 'статус сохраняется');
  assert.equal(anonymized.rows[0].version, 2);

  for (const id of [noAddressId, activeId, confirmedId, recentId, futureId]) {
    const row = await pool.query('SELECT version FROM bookings WHERE id = $1', [id]);
    assert.equal(row.rows[0].version, 1, 'нетронутая бронь не меняет версию');
  }
  assert.equal(report.skippedActive, 2, 'активные pending и confirmed пропущены');

  const audit = await pool.query(
    "SELECT entity_id, after FROM audit_events WHERE action = 'booking.anonymize'",
  );
  assert.equal(audit.rows.length, 1);
  assert.equal(audit.rows[0].entity_id, oldId);
  assert.equal(JSON.stringify(audit.rows[0].after).includes('Маяковского'), false);

  const second = await runRetention(pool, {
    now: NOW,
    dryRun: false,
    types: ['bookings'],
  });
  assert.equal(typeReport(second, 'bookings').affected, 0, 'повтор не меняет данные');

  assert.equal(JSON.stringify(summary).includes('Маяковского'), false, 'ПДн в отчёте');
});

test('bookings: граница срока и пачки', async () => {
  await resetAndMigrate(pool);
  await insertBookingScene();
  const exactId = await insertBooking({ updatedAt: monthsAgo(12) });
  const olderId = await insertBooking({
    updatedAt: new Date(monthsAgo(12).getTime() - 1000),
  });
  for (let index = 0; index < 3; index += 1) {
    await insertBooking();
  }

  const summary = await runRetention(pool, {
    now: NOW,
    dryRun: false,
    batchSize: 2,
    types: ['bookings'],
  });
  const report = typeReport(summary, 'bookings');
  assert.equal(report.affected, 4);
  assert.equal(report.batches, 2);

  const exact = await pool.query('SELECT address FROM bookings WHERE id = $1', [exactId]);
  assert.ok(exact.rows[0].address, 'ровно 12 месяцев не трогаем');
  const older = await pool.query('SELECT address FROM bookings WHERE id = $1', [olderId]);
  assert.equal(older.rows[0].address, null, 'на секунду старше — обезличиваем');
});

test('аудит: старые события удаляются пачками, append-only не обходится', async () => {
  await resetAndMigrate(pool);
  await insertAudit(monthsAgo(13));
  await insertAudit(monthsAgo(14));
  await insertAudit(monthsAgo(15));
  const recentId = await insertAudit(daysAgo(1));

  const summary = await runRetention(pool, {
    now: NOW,
    dryRun: false,
    batchSize: 2,
    types: ['audit_events'],
  });
  const report = typeReport(summary, 'audit_events');
  assert.equal(report.action, 'delete');
  assert.equal(report.affected, 3);
  assert.equal(report.batches, 2);

  const left = await pool.query(
    "SELECT id FROM audit_events WHERE action = 'request.create' ORDER BY id",
  );
  assert.deepEqual(left.rows.map((row) => row.id), [recentId]);

  // Обычный DELETE по-прежнему запрещён.
  await assert.rejects(
    () => pool.query('DELETE FROM audit_events WHERE id = $1', [recentId]),
    /append-only/,
  );
  // Cutoff не даёт удалить более свежую строку.
  await assert.rejects(
    () =>
      withTransaction(pool, async (client) => {
        await client.query(
          `SELECT set_config('uyut.audit_retention_before', $1, true)`,
          [daysAgo(2).toISOString()],
        );
        await client.query('DELETE FROM audit_events WHERE id = $1', [recentId]);
      }),
    (error) => /append-only/.test(error?.cause?.message ?? ''),
  );
  await assert.rejects(
    () => pool.query("UPDATE audit_events SET action = 'x' WHERE id = $1", [recentId]),
    /append-only/,
  );
  await assert.rejects(() => pool.query('TRUNCATE audit_events'), /append-only/);

  const summaryAudit = await pool.query(
    "SELECT action, after FROM audit_events WHERE action = 'retention.run'",
  );
  assert.equal(summaryAudit.rows.length, 1);
  assert.equal(JSON.stringify(summaryAudit.rows[0].after).includes('Анна'), false);
});

test('аудит: cutoff не может быть мягче утверждённой политики', async () => {
  await resetAndMigrate(pool);
  const recentId = await insertAudit(daysAgo(1));
  const oldId = await insertAudit(monthsAgo(13));

  await assert.rejects(
    () =>
      withTransaction(pool, async (client) => {
        await client.query(
          `SELECT set_config('uyut.audit_retention_before', 'infinity', true)`,
        );
        await client.query('DELETE FROM audit_events WHERE id = $1', [recentId]);
      }),
    (error) => /append-only/.test(error?.cause?.message ?? ''),
  );

  const left = await pool.query('SELECT count(*)::int AS n FROM audit_events WHERE id = $1', [
    recentId,
  ]);
  assert.equal(left.rows[0].n, 1);

  // Будущий конечный cutoff тоже отклоняется (не только infinity).
  const { rows } = await pool.query(
    `SELECT now() - retention + interval '2 minutes' AS cutoff
       FROM retention_policy WHERE data_type = 'audit_events'`,
  );
  await assert.rejects(
    () =>
      withTransaction(pool, async (client) => {
        await client.query(`SELECT set_config('uyut.audit_retention_before', $1, true)`, [
          rows[0].cutoff.toISOString(),
        ]);
        // Старая строка прошла бы проверку по возрасту, поэтому отказ
        // доказывает именно сверку cutoff с политикой.
        await client.query('DELETE FROM audit_events WHERE id = $1', [oldId]);
      }),
    (error) => /append-only/.test(error?.cause?.message ?? ''),
  );

  const oldLeft = await pool.query(
    'SELECT count(*)::int AS n FROM audit_events WHERE id = $1',
    [oldId],
  );
  assert.equal(oldLeft.rows[0].n, 1, 'старая строка не удалена мягким cutoff');
});

test('сбой после первого типа сохраняет частичный отчёт, dry-run его не стирает', async () => {
  await resetAndMigrate(pool);
  await insertAudit(monthsAgo(13));
  await insertRequest();
  // requests поддерживает только anonymize; delete — ошибка политики.
  await pool.query(
    "UPDATE retention_policy SET action = 'delete' WHERE data_type = 'requests'",
  );

  await assert.rejects(
    () =>
      runRetention(pool, {
        now: NOW,
        dryRun: false,
        batchSize: 10,
        types: ['audit_events', 'requests'],
      }),
    /только anonymize/,
  );

  const failed = await pool.query('SELECT status, report FROM retention_state WHERE id = 1');
  assert.equal(failed.rows[0].status, 'failed');
  const auditReport = failed.rows[0].report.types.find(
    (item) => item.dataType === 'audit_events',
  );
  assert.equal(auditReport.affected, 1, 'завершённый тип попал в отчёт');

  await runRetention(pool, { now: NOW, dryRun: true, types: ['audit_events'] });
  const afterDry = await pool.query('SELECT status, report FROM retention_state WHERE id = 1');
  assert.deepEqual(afterDry.rows[0], failed.rows[0], 'dry-run не стирает failed');
});

test('политика с неподдерживаемым действием не удаляет данные', async () => {
  await resetAndMigrate(pool);
  const oldId = await insertAudit(monthsAgo(13));
  await pool.query(
    "UPDATE retention_policy SET action = 'anonymize' WHERE data_type = 'audit_events'",
  );

  await assert.rejects(
    () => runRetention(pool, { now: NOW, dryRun: false, types: ['audit_events'] }),
    /только delete/,
  );
  const left = await pool.query('SELECT count(*)::int AS n FROM audit_events WHERE id = $1', [oldId]);
  assert.equal(left.rows[0].n, 1, 'аудит не удалён при неверном действии');
  const state = await pool.query('SELECT status, error_code FROM retention_state WHERE id = 1');
  assert.equal(state.rows[0].status, 'failed');
  assert.match(state.rows[0].error_code, /^Error$/);
});

test('параллельный запуск не выполняется, lock освобождается', async () => {
  await resetAndMigrate(pool);
  const holder = await pool.connect();
  try {
    await holder.query('SELECT pg_advisory_lock($1)', [RETENTION_LOCK_KEY]);
    const locked = await runRetention(pool, { now: NOW, dryRun: true });
    assert.equal(locked.status, 'locked');
  } finally {
    await holder.query('SELECT pg_advisory_unlock($1)', [RETENTION_LOCK_KEY]);
    holder.release();
  }

  const afterUnlock = await runRetention(pool, { now: NOW, dryRun: true });
  assert.equal(afterUnlock.status, 'ok');
});

test('метрики показывают последний retention-запуск без ПДн', async () => {
  await resetAndMigrate(pool);
  await insertRequest();
  await runRetention(pool, { now: NOW, dryRun: false, batchSize: DEFAULT_RETENTION_BATCH_SIZE });

  const snapshot = await collectMetrics(pool, { now: NOW });
  assert.equal(snapshot.retention.status, 'ok');
  assert.equal(snapshot.retention.affected, 1);

  const text = renderPrometheus(snapshot);
  assert.match(text, /uyut_retention_last_run_success 1/);
  assert.match(
    text,
    /uyut_retention_type_affected_total\{data_type="requests",action="anonymize"\} 1/,
  );
  for (const pii of ['Анна', '+79085403888', '9085403888', 'Хотим впервые']) {
    assert.equal(text.includes(pii), false);
  }
});

test('неизвестный тип данных — ошибка, состояние failed', async () => {
  await resetAndMigrate(pool);
  await assert.rejects(
    () => runRetention(pool, { now: NOW, dryRun: false, types: ['unknown'] }),
    /неизвестный тип/,
  );
  const state = await pool.query('SELECT status, error_code FROM retention_state WHERE id = 1');
  assert.equal(state.rows[0].status, 'failed');
  assert.match(state.rows[0].error_code, /^TypeError$/);

  const metrics = await collectMetrics(pool, { now: NOW });
  assert.equal(metrics.retention.status, 'failed');
  assert.match(renderPrometheus(metrics), /uyut_retention_last_run_success 0/);
});
