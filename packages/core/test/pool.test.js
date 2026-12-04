import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { createTestPool, resetAndMigrate, testDatabaseUrl, withRollback } from './helpers/db.js';
import { closePool, createPool, query, withTransaction } from '../src/db/pool.js';
import {
  isDatabaseUnavailable,
  normalizeDatabaseError,
} from '../src/db/errors.js';
const pool = createTestPool();

after(async () => {
  await pool.end();
});

test('withTransaction коммитит изменения', async () => {
  await resetAndMigrate(pool);

  await withTransaction(pool, async (client) => {
    await client.query('CREATE TABLE committed_probe (id int)');
  });

  const { rows } = await pool.query("SELECT to_regclass('public.committed_probe') AS t");
  assert.ok(rows[0].t, 'таблица должна остаться после COMMIT');
});

test('withTransaction откатывает изменения при ошибке', async () => {
  await resetAndMigrate(pool);

  await assert.rejects(
    () =>
      withTransaction(pool, async (client) => {
        await client.query('CREATE TABLE rolled_back_probe (id int)');
        throw new Error('domain failure');
      }),
    /domain failure/,
  );

  const { rows } = await pool.query("SELECT to_regclass('public.rolled_back_probe') AS t");
  assert.equal(rows[0].t, null, 'таблица не должна остаться после ROLLBACK');
});

test('withRollback изолирует тест и не оставляет данных', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    await client.query('CREATE TABLE isolated_probe (id int)');
    await client.query('INSERT INTO isolated_probe (id) VALUES (1)');
    const { rows } = await client.query('SELECT count(*)::int AS n FROM isolated_probe');
    assert.equal(rows[0].n, 1);
  });

  const { rows } = await pool.query("SELECT to_regclass('public.isolated_probe') AS t");
  assert.equal(rows[0].t, null, 'изменения теста должны откатиться');
});

test('query возвращает строки без изменений', async () => {
  await resetAndMigrate(pool);
  const { rows } = await query(pool, 'SELECT 1 AS value');
  assert.equal(rows[0].value, 1);
});

test('недоступная БД даёт DatabaseUnavailableError, а не падение', async () => {
  const badPool = createPool({
    connectionString: 'postgres://uyut:uyut@127.0.0.1:1/uyut',
    connectionTimeoutMillis: 500,
  });

  try {
    await assert.rejects(
      () => withTransaction(badPool, async () => 'never'),
      (error) => {
        assert.equal(error.code, 'DB_UNAVAILABLE');
        assert.equal(isDatabaseUnavailable(error), true);
        return true;
      },
    );
  } finally {
    await closePool(badPool);
  }
});

test('createPool без connectionString падает понятной ошибкой', () => {
  assert.throws(() => createPool(), /connectionString/);
});

test('TEST_DATABASE_URL защищает от рабочей БД', () => {
  assert.throws(() => testDatabaseUrl({}), /TEST_DATABASE_URL не задан/);
  assert.throws(
    () => testDatabaseUrl({ TEST_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/uyut' }),
    /имя должно оканчиваться на "test"/,
  );
  assert.throws(
    () => testDatabaseUrl({ TEST_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/latest' }),
    /имя должно оканчиваться на "test"/,
  );
  assert.throws(
    () => testDatabaseUrl({ TEST_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/contest' }),
    /имя должно оканчиваться на "test"/,
  );
  assert.throws(
    () =>
      testDatabaseUrl({
        TEST_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/uyut_test',
        DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/uyut_test',
      }),
    /совпадает с DATABASE_URL/,
  );
  assert.equal(
    testDatabaseUrl({ TEST_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/uyut_test' }),
    'postgres://u:p@127.0.0.1:5432/uyut_test',
  );
  assert.equal(
    testDatabaseUrl({
      TEST_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/uyut_test_audit',
    }),
    'postgres://u:p@127.0.0.1:5432/uyut_test_audit',
    'отдельная тестовая БД с суффиксом должна приниматься',
  );
});

test('normalizeDatabaseError распознаёт таймаут pg-pool без code', () => {
  const timeout = normalizeDatabaseError(
    new Error('Connection terminated due to connection timeout'),
  );
  assert.equal(timeout.code, 'DB_UNAVAILABLE');
  assert.equal(isDatabaseUnavailable(timeout), true);

  const terminated = normalizeDatabaseError(new Error('Connection terminated unexpectedly'));
  assert.equal(terminated.code, 'DB_UNAVAILABLE');

  const exhausted = normalizeDatabaseError(
    new Error('timeout exceeded when trying to connect'),
  );
  assert.equal(exhausted.code, 'DB_UNAVAILABLE');
  assert.equal(isDatabaseUnavailable(exhausted), true);
});

test('normalizeDatabaseError сохраняет код PostgreSQL и не трогает домен', () => {
  const unique = normalizeDatabaseError({ code: '23505', detail: 'duplicate key' });
  assert.equal(unique.code, 'PG_23505');

  const shutdown = normalizeDatabaseError({ code: '57P01' });
  assert.equal(shutdown.code, 'DB_UNAVAILABLE');

  const domain = new Error('validation');
  assert.equal(normalizeDatabaseError(domain), domain);
});
