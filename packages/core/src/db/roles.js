// Роль приложения (TD-006): API и worker ходят в БД как `uyut_app`, а не как
// владелец схемы. Роль получает только DML на данные; DDL, владение таблицами
// и членство в роли-владельце остаются у миграций. Поэтому приложение не может
// отключить append-only триггеры или переписать аудит через ALTER/DROP.
//
// Пароль роли не хранится в SQL-файлах и не логируется приложением:
// `db:migrate` берёт его из POSTGRES_APP_PASSWORD и выставляет через
// format(%L). PostgreSQL с log_statement=all всё равно запишет текст
// ALTER ROLE — на время миграции такой режим включать не нужно. Миграция
// 0011 создаёт роль и раздаёт права, а этот модуль повторяет идемпотентную
// настройку после восстановления бэкапа (pg_restore идёт с --no-acl).
import pg from 'pg';
import { normalizeDatabaseError } from './errors.js';
import { withTransaction } from './pool.js';
import { APP_ROLE } from './app-url.js';

export { APP_ROLE };

const { Pool } = pg;

// Пароль должен быть URL-безопасным: compose собирает из него APP_DATABASE_URL
// и DATABASE_URL для контейнеров. Спецсимволы вроде @, :, /, % сломали бы URL,
// поэтому разрешаем только буквы, цифры, точку, подчёркивание и дефис.
const APP_PASSWORD_RE = /^[A-Za-z0-9._-]{8,}$/;
const ROLE_NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/;

export function assertAppPassword(password) {
  if (typeof password !== 'string' || !APP_PASSWORD_RE.test(password)) {
    throw new Error(
      'POSTGRES_APP_PASSWORD: ожидается не менее 8 символов [A-Za-z0-9._-] ' +
        '(URL-безопасный пароль для роли приложения).',
    );
  }
}

function assertRoleName(role) {
  if (typeof role !== 'string' || !ROLE_NAME_RE.test(role)) {
    throw new Error('role: ожидается имя роли PostgreSQL [a-z_][a-z0-9_]{0,62}.');
  }
}

// Идемпотентно создаёт/настраивает LOGIN-роль приложения. Пароль передаётся
// только через format(%L), поэтому кавычки и обратные слэши безопасны.
export async function ensureAppRole(executor, { password, role = APP_ROLE } = {}) {
  assertAppPassword(password);
  assertRoleName(role);

  try {
    // CREATE ROLE IF NOT EXISTS в PostgreSQL нет. DO-блок с format(%I/%L)
    // закрывает гонку двух параллельных провижинингов.
    const { rows } = await executor.query(
      `SELECT format(
         'DO $do$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = %L) THEN
              CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
            END IF;
          END $do$;',
         $1::text, $1::text
       ) AS sql`,
      [role],
    );
    await executor.query(rows[0].sql);

    const altered = await executor.query(
      `SELECT format(
         'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L',
         $1::text, $2::text
       ) AS sql`,
      [role, password],
    );
    await executor.query(altered.rows[0].sql);

    // Проверяем инвариант на каждом выкате, а не только при первой миграции:
    // владение (включая схемы, функции и текущую БД) или membership снова
    // вернули бы DDL.
    const owned = await executor.query(
      `SELECT count(*)::int AS n
         FROM (
           SELECT 1
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relowner = $1::regrole
              AND n.nspname NOT IN ('pg_catalog', 'information_schema')
              AND n.nspname NOT LIKE 'pg_temp_%'
              AND n.nspname NOT LIKE 'pg_toast%'
           UNION ALL
           SELECT 1
             FROM pg_namespace n
            WHERE n.nspowner = $1::regrole
              AND n.nspname NOT IN ('pg_catalog', 'information_schema')
              AND n.nspname NOT LIKE 'pg_temp_%'
              AND n.nspname NOT LIKE 'pg_toast%'
           UNION ALL
           SELECT 1
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE p.proowner = $1::regrole
              AND n.nspname NOT IN ('pg_catalog', 'information_schema')
              AND n.nspname NOT LIKE 'pg_temp_%'
              AND n.nspname NOT LIKE 'pg_toast%'
           UNION ALL
           SELECT 1
             FROM pg_type t
             JOIN pg_namespace n ON n.oid = t.typnamespace
            WHERE t.typowner = $1::regrole
              AND t.typrelid = 0
              AND n.nspname NOT IN ('pg_catalog', 'information_schema')
              AND n.nspname NOT LIKE 'pg_temp_%'
              AND n.nspname NOT LIKE 'pg_toast%'
           UNION ALL
           SELECT 1
             FROM pg_extension e
            WHERE e.extowner = $1::regrole
           UNION ALL
           SELECT 1
             FROM pg_database d
            WHERE d.datname = current_database()
              AND d.datdba = $1::regrole
         ) owned_objects`,
      [role],
    );
    if (owned.rows[0].n > 0) {
      throw new Error(
        `Роль ${role} владеет ${owned.rows[0].n} объектами: нужна роль без владения (TD-006).`,
      );
    }
    const membership = await executor.query(
      `SELECT granted.rolname AS granted
         FROM pg_auth_members m
         JOIN pg_roles granted ON granted.oid = m.roleid
         JOIN pg_roles member ON member.oid = m.member
        WHERE member.rolname = $1
        LIMIT 1`,
      [role],
    );
    if (membership.rowCount > 0) {
      throw new Error(
        `Роль ${role} является участником роли ${membership.rows[0].granted}: уберите membership (TD-006).`,
      );
    }
  } catch (error) {
    throw normalizeDatabaseError(error);
  }
}

// Идемпотентно раздаёт права роли приложения. Вызывается после миграций и
// после восстановления бэкапа, потому что pg_restore идёт с --no-acl.
// Пул оборачивается в транзакцию; для client/poolClient транзакцией управляет
// вызывающий (в CLI и миграциях всегда передаётся пул).
//
// Важные исключения из общего DML:
// - audit_events: вставка/чтение/удаление по retention; UPDATE запрещён;
// - retention_policy и consent_versions: только чтение, иначе приложение
//   могло бы расширить срок хранения или переписать доказательство согласия;
// - schema_migrations: только чтение (readiness); DML — у миграций;
// - settings_versions: вставка через триггер, история не редактируется.
export async function ensureAppPrivileges(executor) {
  const role = APP_ROLE;
  assertRoleName(role);

  const statements = [
    `REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM ${quoteIdentifier(role)}`,
    `REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM ${quoteIdentifier(role)}`,
    `REVOKE ALL ON SCHEMA public FROM ${quoteIdentifier(role)}`,
    `GRANT USAGE ON SCHEMA public TO ${quoteIdentifier(role)}`,
    'REVOKE CREATE ON SCHEMA public FROM PUBLIC',
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${quoteIdentifier(role)}`,
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${quoteIdentifier(role)}`,
    `REVOKE UPDATE ON audit_events FROM ${quoteIdentifier(role)}`,
    `REVOKE DELETE ON requests FROM ${quoteIdentifier(role)}`,
    `REVOKE UPDATE, DELETE ON request_status_history FROM ${quoteIdentifier(role)}`,
    `REVOKE DELETE ON worker_heartbeats FROM ${quoteIdentifier(role)}`,
    `REVOKE DELETE ON retention_state FROM ${quoteIdentifier(role)}`,
    `REVOKE INSERT, UPDATE, DELETE ON retention_policy FROM ${quoteIdentifier(role)}`,
    `REVOKE INSERT, UPDATE, DELETE ON consent_versions FROM ${quoteIdentifier(role)}`,
    `REVOKE UPDATE, DELETE ON settings_versions FROM ${quoteIdentifier(role)}`,
    `REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM ${quoteIdentifier(role)}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public
       REVOKE ALL ON TABLES FROM ${quoteIdentifier(role)}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public
       REVOKE ALL ON SEQUENCES FROM ${quoteIdentifier(role)}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public
       GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${quoteIdentifier(role)}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public
       GRANT USAGE, SELECT ON SEQUENCES TO ${quoteIdentifier(role)}`,
  ];

  async function apply(executorOrClient) {
    for (const sql of statements) {
      await executorOrClient.query(sql);
    }
  }

  try {
    // Пул оборачиваем в транзакцию; готовый client/poolClient выполняет
    // вызывающий (он уже управляет транзакцией или autocommit).
    if (executor instanceof Pool) {
      await withTransaction(executor, apply);
    } else if (typeof executor.query === 'function') {
      await apply(executor);
    } else {
      throw new TypeError('ensureAppPrivileges: нужен пул или клиент PostgreSQL.');
    }
  } catch (error) {
    throw normalizeDatabaseError(error);
  }
}

// Имя роли уже проверено регуляркой, но кавычки оставляем явными: SQL
// собирается строкой, потому что GRANT/REVOKE не принимают параметры в
// позиции идентификатора.
function quoteIdentifier(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`;
}
