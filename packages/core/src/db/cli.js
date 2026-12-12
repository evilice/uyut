// CLI миграций и сидов: npm run db:migrate | db:reset | db:seed | db:whoami.
// DATABASE_URL (владелец схемы) читается из окружения; npm-скрипты загружают
// .env. APP_DATABASE_URL — роль приложения uyut_app.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { closePool, createPool } from './pool.js';
import { runMigrations } from './migrate.js';
import { resetDatabase } from './reset.js';
import { assertAppPassword, ensureAppPrivileges, ensureAppRole } from './roles.js';
import { seedWorkshops } from '../services/seed.js';

const COMMANDS = new Set(['migrate', 'reset', 'seed', 'whoami']);
const DEFAULT_WORKSHOPS_FILE = fileURLToPath(
  new URL('../../../../content/workshops.json', import.meta.url),
);
const command = process.argv[2];

function fail(commandName, message) {
  console.error(`db.${commandName}: ${message}`);
  process.exitCode = 1;
}

function createCliPool(connectionString) {
  return createPool({
    connectionString,
    onError: (error) => console.error(`db.pool code=${error.code || error.name}`),
  });
}

async function whoami() {
  const connectionString = process.env.APP_DATABASE_URL || process.env.DATABASE_URL;
  if (!connectionString) {
    fail('whoami', 'APP_DATABASE_URL (или DATABASE_URL) не задан.');
    return;
  }
  const pool = createCliPool(connectionString);
  try {
    const { rows } = await pool.query(
      `SELECT current_user AS "user", current_setting('is_superuser') AS superuser`,
    );
    console.log(JSON.stringify(rows[0]));
  } catch (error) {
    fail('whoami', error.message);
  } finally {
    await closePool(pool);
  }
}

async function seed() {
  if (!process.env.DATABASE_URL) {
    fail('seed', 'DATABASE_URL не задан. Добавьте его в .env (см. .env.example).');
    return;
  }

  const file = process.env.WORKSHOPS_FILE || DEFAULT_WORKSHOPS_FILE;
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    fail('seed', `не удалось прочитать ${file}: ${error.code || error.message}`);
    return;
  }

  let catalog;
  try {
    catalog = JSON.parse(text);
  } catch {
    fail('seed', `${file}: некорректный JSON.`);
    return;
  }

  const checksum = createHash('sha256').update(text).digest('hex');
  const pool = createCliPool(process.env.DATABASE_URL);
  try {
    const report = await seedWorkshops(pool, {
      catalog,
      checksum,
      source: process.env.WORKSHOPS_FILE || undefined,
    });
    console.log(JSON.stringify(report));
    const created = report.services.created.length;
    const differences = report.services.differences.length;
    console.log(
      `db.seed: создано услуг ${created}, расхождений ${differences}, ` +
        `seed.version ${report.seedVersion.version}` +
        (report.seedVersion.updated ? ' (обновлена)' : ''),
    );
  } catch (error) {
    fail('seed', error.message);
  } finally {
    await closePool(pool);
  }
}

async function migrateOrReset(appPassword) {
  if (!process.env.DATABASE_URL) {
    fail(command, 'DATABASE_URL не задан. Добавьте его в .env (см. .env.example).');
    return;
  }
  if (command === 'reset' && process.env.ALLOW_DB_RESET !== '1') {
    fail('reset', 'db:reset удаляет схему public. Для запуска задайте ALLOW_DB_RESET=1.');
    return;
  }
  try {
    assertAppPassword(appPassword);
  } catch (error) {
    fail(command, error.message);
    return;
  }

  const pool = createCliPool(process.env.DATABASE_URL);

  try {
    if (command === 'reset') {
      await resetDatabase(pool);
      console.log('db.reset: схема public пересоздана.');
    }
    const result = await runMigrations(pool, {
      onApply: (migration) => console.log(`db.migrate: применилась ${migration.file}`),
    });
    // Пароль и права роли приложения выставляются после миграций. Повторный
    // запуск идемпотентен и лечит восстановленную базу с pg_restore --no-acl.
    await ensureAppRole(pool, { password: appPassword });
    await ensureAppPrivileges(pool);
    console.log(`db.migrate: применено ${result.applied.length}, всего ${result.total}.`);
    console.log('db.migrate: роль приложения uyut_app готова.');
  } catch (error) {
    fail(command, error.message);
  } finally {
    await closePool(pool);
  }
}

async function main() {
  if (!COMMANDS.has(command)) {
    console.error('Использование: node packages/core/src/db/cli.js migrate|reset|seed|whoami');
    process.exitCode = 2;
    return;
  }
  if (command === 'whoami') {
    await whoami();
    return;
  }
  if (command === 'seed') {
    await seed();
    return;
  }
  await migrateOrReset(process.env.POSTGRES_APP_PASSWORD);
}

await main();
