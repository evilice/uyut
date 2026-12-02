// CLI миграций: npm run db:migrate | db:reset.
// DATABASE_URL читается из окружения (npm-скрипты загружают .env).
import { closePool, createPool } from './pool.js';
import { runMigrations } from './migrate.js';
import { resetDatabase } from './reset.js';

const COMMANDS = new Set(['migrate', 'reset']);
const command = process.argv[2];

function fail(commandName, message) {
  console.error(`db.${commandName}: ${message}`);
  process.exitCode = 1;
}

async function main() {
  if (!COMMANDS.has(command)) {
    console.error('Использование: node packages/core/src/db/cli.js migrate|reset');
    process.exitCode = 2;
    return;
  }
  if (!process.env.DATABASE_URL) {
    fail(command, 'DATABASE_URL не задан. Добавьте его в .env (см. .env.example).');
    return;
  }
  if (command === 'reset' && process.env.ALLOW_DB_RESET !== '1') {
    fail(command, 'db:reset удаляет схему public. Для запуска задайте ALLOW_DB_RESET=1.');
    return;
  }

  const pool = createPool({
    connectionString: process.env.DATABASE_URL,
    onError: (error) => console.error(`db.pool code=${error.code || error.name}`),
  });

  try {
    if (command === 'reset') {
      await resetDatabase(pool);
      console.log('db.reset: схема public пересоздана.');
    }
    const result = await runMigrations(pool, {
      onApply: (migration) => console.log(`db.migrate: применилась ${migration.file}`),
    });
    console.log(`db.migrate: применено ${result.applied.length}, всего ${result.total}.`);
  } catch (error) {
    fail(command, error.message);
  } finally {
    await closePool(pool);
  }
}

await main();
