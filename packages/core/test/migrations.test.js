import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createTestPool, resetAndMigrate } from './helpers/db.js';
import {
  MIGRATION_LOCK_KEY,
  readMigrations,
  runMigrations,
} from '../src/db/migrate.js';
import { resetDatabase } from '../src/db/reset.js';

const pool = createTestPool();
const dirs = [];

after(async () => {
  await pool.end();
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

// Временный каталог миграций для одного теста.
async function fixture(files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'uyut-migrations-'));
  dirs.push(dir);
  for (const [name, sql] of Object.entries(files)) {
    await writeFile(path.join(dir, name), sql);
  }
  return dir;
}

test('миграции применяются с нуля, повторный запуск идемпотентен', async () => {
  await resetDatabase(pool);

  const first = await runMigrations(pool);
  assert.ok(first.applied.includes('1'), 'базовая миграция должна примениться');
  assert.ok(first.total >= 1);

  const second = await runMigrations(pool);
  assert.deepEqual(second.applied, [], 'повторный запуск не применяет миграции заново');

  const { rows } = await pool.query('SELECT count(*)::int AS n FROM schema_migrations');
  assert.equal(rows[0].n, first.total);
});

test('параллельные runner ждут advisory lock и не применяют дважды', async () => {
  const dir = await fixture({
    '001-slow.sql': 'SELECT pg_sleep(0.4); CREATE TABLE lock_probe (id int);',
  });
  await resetDatabase(pool);

  const secondPool = createTestPool();
  try {
    const [first, second] = await Promise.all([
      runMigrations(pool, { dir }),
      runMigrations(secondPool, { dir }),
    ]);

    assert.equal(first.applied.length + second.applied.length, 1);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM schema_migrations');
    assert.equal(rows[0].n, 1, 'запись о миграции должна быть одна');
  } finally {
    await secondPool.end();
  }
});

test('изменённая применённая миграция отклоняется', async () => {
  const dir = await fixture({
    '001-checksum.sql': 'CREATE TABLE checksum_probe (id int);',
  });
  await resetDatabase(pool);
  await runMigrations(pool, { dir });

  await writeFile(path.join(dir, '001-checksum.sql'), 'CREATE TABLE checksum_probe (id bigint);');
  await assert.rejects(() => runMigrations(pool, { dir }), /изменена после применения/);
});

test('удалённая применённая миграция отклоняется', async () => {
  const dir = await fixture({
    '001-removed.sql': 'CREATE TABLE removed_probe (id int);',
  });
  await resetDatabase(pool);
  await runMigrations(pool, { dir });

  await unlink(path.join(dir, '001-removed.sql'));
  await assert.rejects(() => runMigrations(pool, { dir }), /отсутствует в каталоге/);
});

test('миграция с номером меньше применённой отклоняется', async () => {
  const dir = await fixture({
    '002-second.sql': 'CREATE TABLE second_probe (id int);',
  });
  await resetDatabase(pool);
  await runMigrations(pool, { dir });

  await writeFile(path.join(dir, '001-first.sql'), 'CREATE TABLE first_probe (id int);');
  await assert.rejects(() => runMigrations(pool, { dir }), /старше применённой версии 2/);

  const table = await pool.query("SELECT to_regclass('public.first_probe') AS t");
  assert.equal(table.rows[0].t, null, 'запоздалая миграция не должна примениться');
});

test('переименованная применённая миграция отклоняется', async () => {
  const dir = await fixture({
    '001-old-name.sql': 'CREATE TABLE rename_probe (id int);',
  });
  await resetDatabase(pool);
  await runMigrations(pool, { dir });

  await rename(path.join(dir, '001-old-name.sql'), path.join(dir, '001-new-name.sql'));
  await assert.rejects(() => runMigrations(pool, { dir }), /переименована после применения/);
});

test('ошибка в миграции откатывает её транзакцию целиком', async () => {
  const dir = await fixture({
    '001-broken.sql': 'CREATE TABLE rollback_probe (id int); SELECT 1/0;',
  });
  await resetDatabase(pool);

  await assert.rejects(() => runMigrations(pool, { dir }), /не применена/);

  const table = await pool.query("SELECT to_regclass('public.rollback_probe') AS t");
  assert.equal(table.rows[0].t, null, 'таблица из упавшей миграции не должна остаться');

  const applied = await pool.query('SELECT count(*)::int AS n FROM schema_migrations');
  assert.equal(applied.rows[0].n, 0, 'запись о миграции не должна остаться');
});

test('ожидание advisory lock ограничено таймаутом', async () => {
  const dir = await fixture({
    '001-locked.sql': 'CREATE TABLE locked_probe (id int);',
  });
  await resetDatabase(pool);

  const holder = await pool.connect();
  try {
    await holder.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await assert.rejects(
      () => runMigrations(pool, { dir, lockTimeoutMs: 100 }),
      /Не удалось получить блокировку миграций за 100 мс/,
    );

    const table = await pool.query("SELECT to_regclass('public.locked_probe') AS t");
    assert.equal(table.rows[0].t, null, 'миграция не должна примениться без блокировки');
  } finally {
    await holder.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    holder.release();
  }

  // После освобождения блокировки обычный запуск снова работает.
  const after = await runMigrations(pool, { dir, lockTimeoutMs: 1000 });
  assert.deepEqual(after.applied, ['1']);
});

test('имена миграций и дубликаты номеров проверяются', async () => {
  const badName = await fixture({ 'init.sql': 'SELECT 1;' });
  await assert.rejects(() => readMigrations(badName), /Некорректное имя миграции/);

  const duplicate = await fixture({
    '001-one.sql': 'SELECT 1;',
    '1_two.sql': 'SELECT 2;',
  });
  await assert.rejects(() => readMigrations(duplicate), /Дублируется номер миграции 1/);
});

test('resetAndMigrate пересоздаёт схему и применяет миграции', async () => {
  await resetAndMigrate(pool);
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM schema_migrations');
  assert.ok(rows[0].n >= 1);
});
