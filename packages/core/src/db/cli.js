// CLI миграций: npm run db:migrate | db:reset | db:whoami.
// DATABASE_URL (владелец схемы) читается из окружения; npm-скрипты загружают
// .env. APP_DATABASE_URL — роль приложения uyut_app.
import { closePool, createPool } from './pool.js';
import { runMigrations } from './migrate.js';
import { resetDatabase } from './reset.js';
import { assertAppPassword, ensureAppPrivileges, ensureAppRole } from './roles.js';

const COMMANDS = new Set(['migrate', 'reset', 'whoami']);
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
    console.error('Использование: node packages/core/src/db/cli.js migrate|reset|whoami');
    process.exitCode = 2;
    return;
  }
  if (command === 'whoami') {
    await whoami();
    return;
  }
  await migrateOrReset(process.env.POSTGRES_APP_PASSWORD);
}

await main();
