// TD-006: граница прав роли приложения uyut_app.
//
// Проверяем не только атрибуты роли, но и реальный путь: отдельный LOGIN
// (член uyut_app) создаёт заявку, двигает статус, доставляет outbox и запускает
// retention. При этом DDL, отключение триггера и правка аудита запрещены.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

import { createPool } from '../src/db/pool.js';
import { assertAppPassword, ensureAppPrivileges, ensureAppRole } from '../src/db/roles.js';
import { normalizeRequest } from '../src/domain/request-contract.js';
import { createRequest, transitionRequest } from '../src/services/requests.js';
import { processOutboxBatch } from '../src/services/outbox-worker.js';
import { runRetention } from '../src/services/retention.js';
import { createTestPool, resetAndMigrate, testDatabaseUrl } from './helpers/db.js';

const owner = createTestPool();
const TEST_ROLE = 'uyut_app_test';
const TEST_PASSWORD = 'test-app-role-password';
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

let appPool;

function requestValue(overrides = {}) {
  const normalized = normalizeRequest(
    { ...RAW, ...overrides },
    { now: NOW, source: 'site' },
  );
  assert.equal(normalized.ok, true, `нормализация не прошла: ${normalized.code}`);
  return normalized.value;
}

before(async () => {
  await resetAndMigrate(owner);

  // Отдельный LOGIN, чтобы проверять настоящий вход, а не только SET ROLE.
  // Имя уникально для теста и не совпадает с боевой ролью uyut_app.
  await owner.query(`DROP ROLE IF EXISTS ${TEST_ROLE}`);
  await owner.query(`CREATE ROLE ${TEST_ROLE} LOGIN PASSWORD '${TEST_PASSWORD}'`);
  await owner.query(`GRANT uyut_app TO ${TEST_ROLE}`);

  const url = new URL(testDatabaseUrl());
  url.username = TEST_ROLE;
  url.password = TEST_PASSWORD;
  appPool = createPool({ connectionString: url.toString(), max: 2 });
});

beforeEach(async () => {
  await resetAndMigrate(owner);
});

after(async () => {
  if (appPool) await appPool.end();
  await owner.query(`DROP ROLE IF EXISTS ${TEST_ROLE}`);
  await owner.end();
});

test('uyut_app без владения, DDL и опасных атрибутов; права только на данные', async () => {
  const role = await owner.query(
    `SELECT rolsuper, rolcreatedb, rolcreaterole, rolcanlogin, rolreplication, rolbypassrls
       FROM pg_roles WHERE rolname = 'uyut_app'`,
  );
  assert.deepEqual(role.rows[0], {
    rolsuper: false,
    rolcreatedb: false,
    rolcreaterole: false,
    rolcanlogin: true,
    rolreplication: false,
    rolbypassrls: false,
  });

  const owned = await owner.query(
    `SELECT count(*)::int AS n
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relowner = 'uyut_app'::regrole
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')`,
  );
  assert.equal(owned.rows[0].n, 0, 'роль приложения не должна владеть объектами');

  const privileges = await owner.query(
    `SELECT
       has_schema_privilege('uyut_app', 'public', 'CREATE') AS schema_create,
       has_table_privilege('uyut_app', 'audit_events', 'INSERT') AS audit_insert,
       has_table_privilege('uyut_app', 'audit_events', 'UPDATE') AS audit_update,
       has_table_privilege('uyut_app', 'audit_events', 'DELETE') AS audit_delete,
       has_table_privilege('uyut_app', 'audit_events', 'TRUNCATE') AS audit_truncate,
       has_table_privilege('uyut_app', 'requests', 'DELETE') AS requests_delete,
       has_table_privilege('uyut_app', 'bookings', 'DELETE') AS bookings_delete,
       has_table_privilege('uyut_app', 'bookings', 'UPDATE') AS bookings_update,
       has_table_privilege('uyut_app', 'request_status_history', 'UPDATE') AS history_update,
       has_table_privilege('uyut_app', 'request_status_history', 'DELETE') AS history_delete,
       has_table_privilege('uyut_app', 'worker_heartbeats', 'DELETE') AS heartbeat_delete,
       has_table_privilege('uyut_app', 'retention_state', 'DELETE') AS retention_state_delete,
       has_table_privilege('uyut_app', 'retention_policy', 'SELECT') AS policy_select,
       has_table_privilege('uyut_app', 'retention_policy', 'UPDATE') AS policy_update,
       has_table_privilege('uyut_app', 'consent_versions', 'SELECT') AS consent_select,
       has_table_privilege('uyut_app', 'consent_versions', 'INSERT') AS consent_insert,
       has_table_privilege('uyut_app', 'settings_versions', 'INSERT') AS settings_insert,
       has_table_privilege('uyut_app', 'settings_versions', 'UPDATE') AS settings_update,
       has_table_privilege('uyut_app', 'schema_migrations', 'SELECT') AS migrations_select,
       has_table_privilege('uyut_app', 'schema_migrations', 'INSERT') AS migrations_insert`,
  );
  assert.deepEqual(privileges.rows[0], {
    schema_create: false,
    audit_insert: true,
    audit_update: false,
    audit_delete: true,
    audit_truncate: false,
    requests_delete: false,
    bookings_delete: false,
    bookings_update: true,
    history_update: false,
    history_delete: false,
    heartbeat_delete: false,
    retention_state_delete: false,
    policy_select: true,
    policy_update: false,
    consent_select: true,
    consent_insert: false,
    settings_insert: true,
    settings_update: false,
    migrations_select: true,
    migrations_insert: false,
  });
});

test('провижининг роли задаёт пароль и отвергает membership', async () => {
  const role = 'uyut_app_provision_test';
  const password = 'provision-test-password';
  await owner.query(`DROP ROLE IF EXISTS ${role}`);
  try {
    assert.throws(() => assertAppPassword('short'), /POSTGRES_APP_PASSWORD/);
    assert.throws(() => assertAppPassword('has space 123'), /POSTGRES_APP_PASSWORD/);
    assert.throws(() => assertAppPassword(''), /POSTGRES_APP_PASSWORD/);

    await ensureAppRole(owner, { role, password });

    // Пароль действительно выставлен: отдельное подключение проходит.
    const url = new URL(testDatabaseUrl());
    url.username = role;
    url.password = password;
    const probe = createPool({ connectionString: url.toString(), max: 1 });
    try {
      const { rows } = await probe.query('SELECT current_user');
      assert.equal(rows[0].current_user, role);
    } finally {
      await probe.end();
    }

    // Любое членство расширяет права (включая SET ROLE) и запрещено.
    const current = await owner.query('SELECT current_user AS name');
    const grantedBy = current.rows[0].name;
    await owner.query(`GRANT "${grantedBy}" TO ${role}`);
    await assert.rejects(
      () => ensureAppRole(owner, { role, password }),
      /участником/,
    );
    await owner.query(`REVOKE "${grantedBy}" FROM ${role}`);
  } finally {
    await owner.query(`DROP ROLE IF EXISTS ${role}`);
  }
});

test('провижининг снимает лишние права и восстанавливает их после --no-acl', async () => {
  // DBA или прошлая настройка могла выдать роли лишнее: провижининг обязан
  // нормализовать права, а не только добавить недостающие.
  await owner.query('GRANT CREATE ON SCHEMA public TO uyut_app');
  await owner.query('GRANT TRUNCATE, TRIGGER, REFERENCES ON requests TO uyut_app');

  await ensureAppPrivileges(owner);

  const normalized = await owner.query(
    `SELECT
       has_schema_privilege('uyut_app', 'public', 'CREATE') AS schema_create,
       has_table_privilege('uyut_app', 'requests', 'TRUNCATE') AS requests_truncate,
       has_table_privilege('uyut_app', 'requests', 'TRIGGER') AS requests_trigger,
       has_table_privilege('uyut_app', 'requests', 'REFERENCES') AS requests_references,
       has_table_privilege('uyut_app', 'requests', 'SELECT') AS requests_select,
       has_table_privilege('uyut_app', 'requests', 'UPDATE') AS requests_update`,
  );
  assert.deepEqual(normalized.rows[0], {
    schema_create: false,
    requests_truncate: false,
    requests_trigger: false,
    requests_references: false,
    requests_select: true,
    requests_update: true,
  });

  // Имитация pg_restore --no-acl: прав нет вообще, провижининг возвращает DML.
  await owner.query('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM uyut_app');
  await owner.query('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM uyut_app');
  await owner.query('REVOKE ALL ON SCHEMA public FROM uyut_app');

  await ensureAppPrivileges(owner);

  const restored = await owner.query(
    `SELECT
       has_schema_privilege('uyut_app', 'public', 'USAGE') AS schema_usage,
       has_table_privilege('uyut_app', 'requests', 'SELECT') AS requests_select,
       has_table_privilege('uyut_app', 'audit_events', 'UPDATE') AS audit_update`,
  );
  assert.deepEqual(restored.rows[0], {
    schema_usage: true,
    requests_select: true,
    audit_update: false,
  });

  // client (не пул) тоже допустим: ensureAppPrivileges не должен повторно
  // вызывать connect() на уже подключённом pg.Client.
  const client = await owner.connect();
  try {
    await ensureAppPrivileges(client);
  } finally {
    client.release();
  }
});

test('ensureAppPrivileges принимает bare pg.Client без повторного connect', async () => {
  const client = new pg.Client({ connectionString: testDatabaseUrl() });
  await client.connect();
  try {
    await ensureAppPrivileges(client);
  } finally {
    await client.end();
  }
});

test('провижининг нормализует default privileges для будущих таблиц', async () => {
  await owner.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public
       GRANT TRUNCATE, TRIGGER, REFERENCES ON TABLES TO uyut_app`,
  );
  await ensureAppPrivileges(owner);

  await owner.query('DROP TABLE IF EXISTS public.td006_defaults_probe');
  await owner.query('DROP SEQUENCE IF EXISTS public.td006_defaults_seq');
  try {
    await owner.query('CREATE TABLE public.td006_defaults_probe (id int)');
    await owner.query('CREATE SEQUENCE public.td006_defaults_seq');
    const future = await owner.query(
      `SELECT
         has_table_privilege('uyut_app', 'td006_defaults_probe', 'SELECT') AS can_select,
         has_table_privilege('uyut_app', 'td006_defaults_probe', 'INSERT') AS can_insert,
         has_table_privilege('uyut_app', 'td006_defaults_probe', 'UPDATE') AS can_update,
         has_table_privilege('uyut_app', 'td006_defaults_probe', 'DELETE') AS can_delete,
         has_table_privilege('uyut_app', 'td006_defaults_probe', 'TRUNCATE') AS can_truncate,
         has_table_privilege('uyut_app', 'td006_defaults_probe', 'TRIGGER') AS can_trigger,
         has_table_privilege('uyut_app', 'td006_defaults_probe', 'REFERENCES') AS can_reference,
         has_sequence_privilege('uyut_app', 'td006_defaults_seq', 'USAGE') AS seq_usage,
         has_sequence_privilege('uyut_app', 'td006_defaults_seq', 'SELECT') AS seq_select,
         has_sequence_privilege('uyut_app', 'td006_defaults_seq', 'UPDATE') AS seq_update`,
    );
    assert.deepEqual(future.rows[0], {
      can_select: true,
      can_insert: true,
      can_update: true,
      can_delete: true,
      can_truncate: false,
      can_trigger: false,
      can_reference: false,
      seq_usage: true,
      seq_select: true,
      seq_update: false,
    });
  } finally {
    await owner.query('DROP TABLE IF EXISTS public.td006_defaults_probe');
    await owner.query('DROP SEQUENCE IF EXISTS public.td006_defaults_seq');
  }
});

test('temp-объекты роли не ломают провижининг', async () => {
  const role = 'uyut_app_tempowner_test';
  const password = 'temp-owner-test-password';
  await owner.query(`DROP ROLE IF EXISTS ${role}`);
  let probePool;
  let session;
  try {
    await ensureAppRole(owner, { role, password });
    const url = new URL(testDatabaseUrl());
    url.username = role;
    url.password = password;
    probePool = createPool({ connectionString: url.toString(), max: 1 });
    session = await probePool.connect();
    await session.query('CREATE TEMP TABLE td006_temp_owned (id int)');

    // Временный объект принадлежит роли, но DDL над public не даёт и не должен
    // блокировать выкат/восстановление.
    await ensureAppRole(owner, { role, password });

    await session.query('DROP TABLE pg_temp.td006_temp_owned');
    session.release();
    session = null;
    await probePool.end();
    probePool = null;
  } finally {
    if (session) {
      try {
        await session.query('DROP TABLE IF EXISTS pg_temp.td006_temp_owned');
      } catch {
        // Соединение могло уже закрыться.
      }
      session.release();
    }
    if (probePool) await probePool.end();
    await owner.query(`DROP ROLE IF EXISTS ${role}`);
  }
});

test('провижининг отвергает владение схемой и функцией', async () => {
  const role = 'uyut_app_owner_test';
  const password = 'owner-test-password';
  await owner.query(`DROP ROLE IF EXISTS ${role}`);
  try {
    await ensureAppRole(owner, { role, password });

    await owner.query('DROP SCHEMA IF EXISTS td006_owned CASCADE');
    await owner.query('CREATE SCHEMA td006_owned');
    await owner.query(`ALTER SCHEMA td006_owned OWNER TO ${role}`);
    await assert.rejects(
      () => ensureAppRole(owner, { role, password }),
      /владеет/,
    );
    await owner.query('DROP SCHEMA td006_owned CASCADE');

    await owner.query('DROP FUNCTION IF EXISTS public.td006_owner_probe()');
    await owner.query(
      `CREATE FUNCTION public.td006_owner_probe() RETURNS int
       LANGUAGE sql AS 'SELECT 1'`,
    );
    await owner.query(`ALTER FUNCTION public.td006_owner_probe() OWNER TO ${role}`);
    await assert.rejects(
      () => ensureAppRole(owner, { role, password }),
      /владеет/,
    );
  } finally {
    await owner.query('DROP FUNCTION IF EXISTS public.td006_owner_probe()');
    await owner.query('DROP SCHEMA IF EXISTS td006_owned CASCADE');
    await owner.query(`DROP ROLE IF EXISTS ${role}`);
  }
});

test('temp-shadow services не обходит обязательный ресурс', async () => {
  const serviceId = '33333333-3333-4333-8333-333333333333';
  const resourceId = '44444444-4444-4444-8444-444444444444';
  const client = await appPool.connect();
  try {
    await client.query('BEGIN');
    try {
      await client.query('DROP TABLE IF EXISTS pg_temp.services');
      await client.query('DROP TABLE IF EXISTS pg_temp.service_resources');
      await client.query('CREATE TEMP TABLE services (id uuid)');
      await client.query(
        'CREATE TEMP TABLE service_resources (service_id uuid, resource_id uuid)',
      );
      await client.query('INSERT INTO services (id) VALUES ($1)', [serviceId]);
      await client.query(
        'INSERT INTO service_resources (service_id, resource_id) VALUES ($1, $2)',
        [serviceId, resourceId],
      );
      await client.query(
        `INSERT INTO public.services (id, slug, title, kind, duration_min, capacity_max)
         VALUES ($1, 'td006-shadow-service', 'TD-006 shadow', 'workshop', 60, 5)`,
        [serviceId],
      );
      // Отложенный constraint trigger должен увидеть public.service_resources,
      // а не временную подмену с «ресурсом».
      await assert.rejects(
        () => client.query('SET CONSTRAINTS ALL IMMEDIATE'),
        /должна быть связана|23514|services_resource_required/,
      );
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    client.release();
  }
});

test('temp-shadow retention_policy не обходит append-only аудит', async () => {
  const client = await appPool.connect();
  try {
    await client.query('BEGIN');
    try {
      // pg_temp ищется первым, поэтому без schema-qualified public.retention_policy
      // функция прочитала бы эту подмену и разрешила удалить свежую строку.
      await client.query('DROP TABLE IF EXISTS pg_temp.retention_policy');
      await client.query(
        `CREATE TEMP TABLE retention_policy (
           data_type text,
           retention interval,
           action text
         )`,
      );
      await client.query(
        `INSERT INTO retention_policy (data_type, retention, action)
         VALUES ('audit_events', interval '-100 years', 'delete')`,
      );
      const inserted = await client.query(
        `INSERT INTO audit_events (actor, source, action, entity_type)
         VALUES ('system', 'system', 'td006.temp_shadow', 'request')
         RETURNING id`,
      );
      const id = inserted.rows[0].id;

      await client.query('SAVEPOINT before_delete');
      await client.query(
        `SELECT set_config(
           'uyut.audit_retention_before',
           (now() + interval '100 years')::text,
           true
         )`,
      );
      await assert.rejects(
        () => client.query('DELETE FROM audit_events WHERE id = $1', [id]),
        /append-only|42501/,
      );
      await client.query('ROLLBACK TO SAVEPOINT before_delete');

      const alive = await client.query(
        'SELECT count(*)::int AS n FROM audit_events WHERE id = $1',
        [id],
      );
      assert.equal(alive.rows[0].n, 1, 'свежая строка аудита не удалена');

      // Валидный retention при наличии temp-shadow всё ещё удаляет старую
      // строку: защита не должна ломать штатную очистку.
      const old = await client.query(
        `INSERT INTO audit_events (actor, source, action, entity_type, created_at)
         VALUES ('system', 'system', 'td006.temp_shadow_old', 'request',
                 now() - interval '14 months')
         RETURNING id`,
      );
      await client.query(
        `SELECT set_config(
           'uyut.audit_retention_before',
           (now() - interval '13 months')::text,
           true
         )`,
      );
      const removed = await client.query(
        'DELETE FROM audit_events WHERE id = $1',
        [old.rows[0].id],
      );
      assert.equal(removed.rowCount, 1, 'старая строка удалена по cutoff');
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    client.release();
  }
});

test('temp-shadow settings_versions не обходит историю настроек', async () => {
  const client = await appPool.connect();
  try {
    await client.query('BEGIN');
    try {
      await client.query(
        `INSERT INTO settings (key, value, updated_by)
         VALUES ('td006.test', '{}'::jsonb, 'test')`,
      );
      await client.query('DROP TABLE IF EXISTS pg_temp.settings_versions');
      await client.query(
        `CREATE TEMP TABLE settings_versions (
           key text,
           value jsonb,
           version integer,
           changed_by text,
           changed_at timestamptz
         )`,
      );
      await client.query(
        `UPDATE settings
            SET value = '{"shadow": true}'::jsonb,
                version = version + 1,
                updated_by = 'system'
          WHERE key = 'td006.test'`,
      );

      const publicHistory = await client.query(
        `SELECT count(*)::int AS n
           FROM public.settings_versions
          WHERE key = 'td006.test'`,
      );
      assert.equal(publicHistory.rows[0].n, 1, 'история записана в public');
      const shadowHistory = await client.query(
        'SELECT count(*)::int AS n FROM settings_versions',
      );
      assert.equal(shadowHistory.rows[0].n, 0, 'временная таблица не используется');
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    client.release();
  }
});

test('роль приложения не может DDL, отключить триггер и переписать аудит', async () => {
  await assert.rejects(
    () => appPool.query('CREATE TABLE app_role_probe (id int)'),
    /permission denied|42501/,
  );
  await assert.rejects(
    () => appPool.query('ALTER TABLE requests ADD COLUMN app_role_probe int'),
    /owner|permission denied|42501/,
  );
  await assert.rejects(
    () => appPool.query('DROP TRIGGER audit_events_append_only ON audit_events'),
    /owner|permission denied|42501/,
  );
  await assert.rejects(
    () => appPool.query('ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only'),
    /owner|permission denied|42501/,
  );
  await assert.rejects(
    () => appPool.query('TRUNCATE audit_events'),
    /permission denied|42501/,
  );
  await assert.rejects(
    () => appPool.query('SET session_replication_role = replica'),
    /permission denied|superuser|42501/i,
  );

  // UPDATE запрещён правами, DELETE — триггером; оба проверяются на живой строке.
  const inserted = await appPool.query(
    `INSERT INTO audit_events (actor, source, action, entity_type)
     VALUES ('system', 'system', 'role.test', 'request')
     RETURNING id`,
  );
  assert.ok(inserted.rows[0].id);

  await assert.rejects(
    () => appPool.query("UPDATE audit_events SET action = 'tampered'"),
    /permission denied|42501/,
  );
  await assert.rejects(
    () => appPool.query('DELETE FROM audit_events'),
    /append-only|42501/,
  );

  const visible = await appPool.query('SELECT count(*)::int AS n FROM audit_events');
  assert.equal(visible.rows[0].n, 1, 'вставка и чтение аудита разрешены');
  const migrations = await appPool.query('SELECT count(*)::int AS n FROM schema_migrations');
  assert.ok(migrations.rows[0].n > 0, 'readiness должен читать schema_migrations');
});

test('роль приложения выполняет заявку, outbox и retention', async () => {
  const created = await createRequest(requestValue(), {
    pool: appPool,
    idempotencyKey: 'app-role-create',
    now: NOW,
  });
  assert.equal(created.created, true);

  const moved = await transitionRequest(created.request.id, 'pending', {
    pool: appPool,
    actor: 'admin-1',
    source: 'admin_ui',
    reason: 'Согласовали время',
    expectedVersion: created.request.version,
    now: NOW,
  });
  assert.equal(moved.changed, true);

  const delivered = [];
  const summary = await processOutboxBatch({
    pool: appPool,
    deliver: async (event) => delivered.push(event.type),
    now: () => new Date(),
  });
  assert.equal(summary.sent, 2);
  assert.equal(summary.dead, 0);
  assert.deepEqual(delivered.sort(), ['request.created', 'request.status_changed']);

  // Старый аудит удаляется retention-джобой под ролью приложения; cutoff
  // сверяется с retention_policy внутри триггера, свежие строки не трогаются.
  await owner.query(
    `INSERT INTO audit_events (actor, source, action, entity_type, created_at)
     VALUES ('system', 'system', 'role.old', 'request', now() - interval '13 months')`,
  );
  const retention = await runRetention(appPool, {
    now: new Date(),
    dryRun: false,
    batchSize: 10,
  });
  assert.equal(retention.status, 'ok');
  const oldAudit = await owner.query(
    `SELECT count(*)::int AS n FROM audit_events WHERE action = 'role.old'`,
  );
  assert.equal(oldAudit.rows[0].n, 0);
});
