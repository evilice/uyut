// Helper интеграционных тестов БД: отдельная тестовая БД, миграции и
// изоляция теста транзакцией с откатом.
import { createPool, TRANSACTION } from '../../src/db/pool.js';
import { runMigrations } from '../../src/db/migrate.js';
import { resetDatabase } from '../../src/db/reset.js';

// Имя тестовой БД обязано оканчиваться на "test" или "test_<суффикс>"
// (отдельная БД задачи/аудита: uyut_test_t04, uyut_test_audit):
// latest/contest и рабочие имена не проходят. Это защита от DROP SCHEMA не в
// той базе.
const TEST_DATABASE_NAME = /(^|[_-])test(?:[_-](?:t\d+|audit))?$/i;

function parseDatabaseUrl(url, name) {
  try {
    return new URL(url);
  } catch {
    throw new Error(`${name}: ожидается корректный postgres URL.`);
  }
}

function databaseName(parsed) {
  return decodeURIComponent(parsed.pathname.replace(/^\//, ''));
}

export function assertTestConnectionString(url, env = process.env) {
  const parsed = parseDatabaseUrl(url, 'TEST_DATABASE_URL');
  const database = databaseName(parsed);

  if (!TEST_DATABASE_NAME.test(database)) {
    throw new Error(
      `TEST_DATABASE_URL указывает на БД "${database}", имя должно оканчиваться ` +
        'на "test" или "test_<суффикс>" (например, uyut_test, uyut_test_t04, ' +
        'uyut_test_audit). Отказ, чтобы не удалить рабочие данные.',
    );
  }

  // Дополнительная страховка: тестовая и рабочая строки не должны совпадать.
  if (env.DATABASE_URL) {
    const working = parseDatabaseUrl(env.DATABASE_URL, 'DATABASE_URL');
    if (working.host === parsed.host && working.pathname === parsed.pathname) {
      throw new Error('TEST_DATABASE_URL совпадает с DATABASE_URL. Отказ от очистки рабочей БД.');
    }
  }

  return url;
}

// TEST_DATABASE_URL обязателен: тесты не должны случайно работать с прод-БД.
export function testDatabaseUrl(env = process.env) {
  const url = env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error(
      'TEST_DATABASE_URL не задан. Запускайте: ' +
        'TEST_DATABASE_URL=postgres://.../uyut_test npm run test:db',
    );
  }
  return assertTestConnectionString(url, env);
}

export function createTestPool(options = {}) {
  // connectionString всегда из TEST_DATABASE_URL: helper не должен уметь
  // подключиться к другой БД по неосторожности.
  return createPool({ max: 5, ...options, connectionString: testDatabaseUrl() });
}

// Полная очистка тестовой БД и применение миграций.
export async function resetAndMigrate(pool, options = {}) {
  const connectionString = pool?.options?.connectionString;
  if (!connectionString) {
    throw new Error('Не удалось подтвердить тестовую БД: у пула нет connectionString.');
  }
  assertTestConnectionString(connectionString);
  await resetDatabase(pool);
  return runMigrations(pool, options);
}

// Изоляция одного теста: всё внутри откатывается, база остаётся чистой.
// Маркер транзакции нужен appendAudit: он пишет только внутри withTransaction
// или эквивалентной транзакции теста.
export async function withRollback(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    client[TRANSACTION] = true;
    return await fn(client);
  } finally {
    try {
      await client.query('ROLLBACK');
    } finally {
      delete client[TRANSACTION];
      client.release();
    }
  }
}
