// Integration-проверки переходов статусов (US-02/T-04): транзакция,
// версия, история, first_response_at, конкурентные переходы и маскирование.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CURRENT_CONSENT_VERSION,
  normalizeRequest,
} from '../src/domain/request-contract.js';
import {
  RequestServiceError,
  createRequest,
  transitionRequest,
} from '../src/services/requests.js';
import { createTestPool, resetAndMigrate } from './helpers/db.js';

const pool = createTestPool();
const CREATED_AT = new Date('2026-12-02T09:00:00Z');
const FIRST_ACTION_AT = new Date('2026-12-02T10:00:00Z');
const SECOND_ACTION_AT = new Date('2026-12-02T11:00:00Z');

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

async function createNew({ idempotencyKey = 'transition-seed', overrides = {} } = {}) {
  const { request } = await createRequest(requestValue(overrides), {
    pool,
    idempotencyKey,
    now: CREATED_AT,
  });
  return request;
}

test('успешный переход: статус, версия, история, first_response_at и аудит', async () => {
  await resetAndMigrate(pool);
  const request = await createNew();

  const result = await transitionRequest(request.id, 'pending', {
    pool,
    actor: 'admin-1',
    source: 'admin_ui',
    reason: 'Согласовали время',
    expectedVersion: request.version,
    now: FIRST_ACTION_AT,
  });

  assert.equal(result.changed, true);
  assert.equal(result.request.status, 'pending');
  assert.equal(result.request.version, request.version + 1);
  assert.equal(result.request.firstResponseAt, FIRST_ACTION_AT.toISOString());
  assert.deepEqual(result.event, {
    requestId: request.id,
    from: 'new',
    to: 'pending',
    actorId: 'admin-1',
    source: 'admin_ui',
    reason: 'Согласовали время',
  });

  const history = await pool.query(
    `SELECT from_status, to_status, actor, source, reason
       FROM request_status_history
      WHERE request_id = $1
      ORDER BY id`,
    [request.id],
  );
  assert.equal(history.rowCount, 2);
  assert.deepEqual(history.rows[1], {
    from_status: 'new',
    to_status: 'pending',
    actor: 'admin-1',
    source: 'admin_ui',
    reason: 'Согласовали время',
  });

  const audit = await pool.query(
    `SELECT actor, source, action, "before", "after"
       FROM audit_events
      WHERE action = 'request.status_change'`,
  );
  assert.equal(audit.rowCount, 1);
  assert.equal(audit.rows[0].actor, 'admin-1');
  assert.equal(audit.rows[0].source, 'admin_ui');
  assert.deepEqual(audit.rows[0].before, { status: 'new', version: 1 });
  assert.equal(audit.rows[0].after.status, 'pending');
  assert.equal(audit.rows[0].after.version, 2);
});

test('неверная версия даёт 409 и не меняет заявку, историю и аудит', async () => {
  await resetAndMigrate(pool);
  const request = await createNew();

  await assert.rejects(
    () =>
      transitionRequest(request.id, 'pending', {
        pool,
        actor: 'admin-1',
        source: 'admin_ui',
        expectedVersion: request.version + 1,
        now: FIRST_ACTION_AT,
      }),
    (error) =>
      error instanceof RequestServiceError &&
      error.code === 'version_conflict' &&
      error.status === 409,
  );

  const row = await pool.query('SELECT status, version FROM requests WHERE id = $1', [
    request.id,
  ]);
  assert.deepEqual(row.rows[0], { status: 'new', version: 1 });
  assert.equal(await count('request_status_history'), 1);
  assert.equal(await count('audit_events'), 1);
});

test('недопустимый переход даёт 409 без записи истории и аудита', async () => {
  await resetAndMigrate(pool);
  const request = await createNew();

  await assert.rejects(
    () =>
      transitionRequest(request.id, 'confirmed', {
        pool,
        actor: 'admin-1',
        source: 'admin_ui',
        expectedVersion: request.version,
        now: FIRST_ACTION_AT,
      }),
    (error) =>
      error instanceof RequestServiceError &&
      error.code === 'invalid_transition' &&
      error.status === 409,
  );

  const row = await pool.query('SELECT status, version FROM requests WHERE id = $1', [
    request.id,
  ]);
  assert.deepEqual(row.rows[0], { status: 'new', version: 1 });
  assert.equal(await count('request_status_history'), 1);
  assert.equal(await count('audit_events'), 1);
});

test('финальный статус неизменяем', async () => {
  await resetAndMigrate(pool);
  const request = await createNew();

  const declined = await transitionRequest(request.id, 'declined', {
    pool,
    actor: 'admin-1',
    source: 'admin_ui',
    reason: 'Клиент передумал',
    expectedVersion: request.version,
    now: FIRST_ACTION_AT,
  });
  assert.equal(declined.request.status, 'declined');

  await assert.rejects(
    () =>
      transitionRequest(request.id, 'pending', {
        pool,
        actor: 'admin-2',
        source: 'admin_ui',
        expectedVersion: declined.request.version,
        now: SECOND_ACTION_AT,
      }),
    (error) =>
      error instanceof RequestServiceError &&
      error.code === 'invalid_transition' &&
      error.status === 409,
  );

  const row = await pool.query('SELECT status, version FROM requests WHERE id = $1', [
    request.id,
  ]);
  assert.deepEqual(row.rows[0], {
    status: 'declined',
    version: declined.request.version,
  });
  assert.equal(await count('request_status_history'), 2);
  assert.equal(await count('audit_events'), 2);
});

test('повтор в тот же статус не пишет историю и не поднимает версию', async () => {
  await resetAndMigrate(pool);
  const request = await createNew();

  const first = await transitionRequest(request.id, 'pending', {
    pool,
    actor: 'admin-1',
    source: 'admin_ui',
    expectedVersion: request.version,
    now: FIRST_ACTION_AT,
  });

  const repeat = await transitionRequest(request.id, 'pending', {
    pool,
    actor: 'admin-1',
    source: 'admin_ui',
    reason: 'Повторный клик',
    expectedVersion: first.request.version,
    now: SECOND_ACTION_AT,
  });

  assert.equal(repeat.changed, false);
  assert.equal(repeat.event, null);
  assert.equal(repeat.request.status, 'pending');
  assert.equal(repeat.request.version, first.request.version);
  assert.equal(repeat.request.firstResponseAt, FIRST_ACTION_AT.toISOString());
  assert.equal(await count('request_status_history'), 2);
  assert.equal(await count('audit_events'), 2);

  // Устаревшая версия в повторе всё равно должна сигнализировать о конфликте.
  await assert.rejects(
    () =>
      transitionRequest(request.id, 'pending', {
        pool,
        actor: 'admin-1',
        source: 'admin_ui',
        expectedVersion: request.version,
        now: SECOND_ACTION_AT,
      }),
    (error) => error.code === 'version_conflict' && error.status === 409,
  );
});

test('first_response_at выставляется один раз', async () => {
  await resetAndMigrate(pool);
  const request = await createNew();

  const pending = await transitionRequest(request.id, 'pending', {
    pool,
    actor: 'admin-1',
    source: 'admin_ui',
    expectedVersion: request.version,
    now: FIRST_ACTION_AT,
  });
  const confirmed = await transitionRequest(request.id, 'confirmed', {
    pool,
    actor: 'admin-1',
    source: 'admin_ui',
    expectedVersion: pending.request.version,
    now: SECOND_ACTION_AT,
  });

  assert.equal(confirmed.request.status, 'confirmed');
  assert.equal(confirmed.request.firstResponseAt, FIRST_ACTION_AT.toISOString());
});

test('конкурентные переходы с одной версией: один успех, второй 409', async () => {
  await resetAndMigrate(pool);
  const request = await createNew();

  const attempts = await Promise.allSettled([
    transitionRequest(request.id, 'pending', {
      pool,
      actor: 'admin-1',
      source: 'admin_ui',
      expectedVersion: request.version,
      now: FIRST_ACTION_AT,
    }),
    transitionRequest(request.id, 'pending', {
      pool,
      actor: 'admin-2',
      source: 'admin_ui',
      expectedVersion: request.version,
      now: FIRST_ACTION_AT,
    }),
  ]);

  const fulfilled = attempts.filter((item) => item.status === 'fulfilled');
  const rejected = attempts.filter((item) => item.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(
    rejected[0].reason instanceof RequestServiceError &&
      rejected[0].reason.code === 'version_conflict',
    true,
  );

  const row = await pool.query('SELECT status, version FROM requests WHERE id = $1', [
    request.id,
  ]);
  assert.deepEqual(row.rows[0], { status: 'pending', version: 2 });
  assert.equal(await count('request_status_history'), 2);
  assert.equal(await count('audit_events'), 2);
});

test('причина в истории маскирует телефон, e-mail и имя', async () => {
  await resetAndMigrate(pool);
  const request = await createNew();

  const result = await transitionRequest(request.id, 'declined', {
    pool,
    actor: 'admin-1',
    source: 'admin_ui',
    reason: 'Анна, +7 (908) 540-38-88, anna@example.com — не дозвонились',
    expectedVersion: request.version,
    now: FIRST_ACTION_AT,
  });

  const history = await pool.query(
    `SELECT reason FROM request_status_history
      WHERE request_id = $1 AND from_status IS NOT NULL`,
    [request.id],
  );
  const reason = history.rows[0].reason;
  assert.equal(
    reason,
    '[имя], [телефон], [email] — не дозвонились',
  );
  assert.ok(!reason.includes('908'), 'телефон не попал в историю');
  assert.ok(!reason.includes('@'), 'e-mail не попал в историю');
  assert.ok(!reason.includes('Анна'), 'имя не попало в историю');
  assert.equal(result.event.reason, reason, 'доменный факт тоже без ПДн');

  const audit = await pool.query(
    `SELECT "before", "after" FROM audit_events WHERE action = 'request.status_change'`,
  );
  const auditText = JSON.stringify(audit.rows[0]);
  assert.ok(!auditText.includes('908'), 'телефон не попал в аудит');
  assert.ok(!auditText.includes('@'), 'e-mail не попал в аудит');
  assert.ok(!auditText.includes('Анна'), 'имя не попало в аудит');
});

test('отсутствующая заявка даёт 404 not_found', async () => {
  await resetAndMigrate(pool);
  const missingId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

  await assert.rejects(
    () =>
      transitionRequest(missingId, 'pending', {
        pool,
        actor: 'admin-1',
        source: 'admin_ui',
        expectedVersion: 1,
        now: FIRST_ACTION_AT,
      }),
    (error) =>
      error instanceof RequestServiceError &&
      error.code === 'not_found' &&
      error.status === 404,
  );

  await assert.rejects(
    () =>
      transitionRequest('not-a-uuid', 'pending', {
        pool,
        actor: 'admin-1',
        source: 'admin_ui',
        expectedVersion: 1,
        now: FIRST_ACTION_AT,
      }),
    (error) =>
      error instanceof RequestServiceError &&
      error.code === 'not_found' &&
      error.status === 404,
  );
});

test('системный переход не выставляет first_response_at, административный — выставляет', async () => {
  await resetAndMigrate(pool);
  const request = await createNew();

  const conflict = await transitionRequest(request.id, 'conflict', {
    pool,
    actor: 'system',
    source: 'system',
    reason: 'slot_conflict',
    expectedVersion: request.version,
    now: FIRST_ACTION_AT,
  });
  assert.equal(conflict.request.firstResponseAt, null);

  const pending = await transitionRequest(request.id, 'pending', {
    pool,
    actor: 'admin-1',
    source: 'admin_ui',
    expectedVersion: conflict.request.version,
    now: SECOND_ACTION_AT,
  });
  assert.equal(pending.request.firstResponseAt, SECOND_ACTION_AT.toISOString());
});

test('подтверждённая AI-команда выставляет first_response_at', async () => {
  await resetAndMigrate(pool);
  const request = await createNew();

  const result = await transitionRequest(request.id, 'pending', {
    pool,
    actor: 'admin-1',
    source: 'ai',
    reason: 'confirmed_command',
    inputHash: 'a'.repeat(64),
    expectedVersion: request.version,
    now: FIRST_ACTION_AT,
  });

  assert.equal(result.request.firstResponseAt, FIRST_ACTION_AT.toISOString());
});

test('системный код причины сохраняется как есть', async () => {
  await resetAndMigrate(pool);
  const request = await createNew();

  await transitionRequest(request.id, 'conflict', {
    pool,
    actor: 'system',
    source: 'system',
    reason: 'slot_conflict',
    expectedVersion: request.version,
    now: FIRST_ACTION_AT,
  });

  const history = await pool.query(
    `SELECT reason, source, actor FROM request_status_history
      WHERE request_id = $1 AND from_status IS NOT NULL`,
    [request.id],
  );
  assert.deepEqual(history.rows[0], {
    reason: 'slot_conflict',
    source: 'system',
    actor: 'system',
  });

  const audit = await pool.query(
    `SELECT source FROM audit_events WHERE action = 'request.status_change'`,
  );
  assert.equal(audit.rows[0].source, 'system');
});
