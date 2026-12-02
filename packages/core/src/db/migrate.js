// Runner SQL-миграций: нумерованные файлы, таблица schema_migrations,
// advisory lock на весь прогон и checksum для запрета менять применённое.
// Только вперёд: откат — новой миграцией. Каждая миграция применяется в своей
// транзакции вместе с записью в schema_migrations.
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeDatabaseError } from './errors.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const migrationsDir = path.resolve(HERE, '../../migrations');

// 001-name.sql / 001_name.sql; версия — ведущие цифры.
const MIGRATION_FILE = /^(\d+)[_-]([a-z0-9][a-z0-9_-]*)\.sql$/i;
// Постоянный ключ advisory lock; не конфликтует с пользовательскими блокировками.
export const MIGRATION_LOCK_KEY = 727_001;
export const DEFAULT_LOCK_TIMEOUT_MS = 30_000;

const CREATE_TABLE = `
  CREATE TABLE IF NOT EXISTS public.schema_migrations (
    version text PRIMARY KEY,
    name text NOT NULL,
    checksum text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )
`;

function checksumOf(contents) {
  return `sha256:${createHash('sha256').update(contents).digest('hex')}`;
}

export async function readMigrations(dir = migrationsDir) {
  let entries;
  try {
    entries = await readdir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`Каталог миграций не найден: ${dir}`);
    }
    throw error;
  }

  const migrations = [];
  for (const file of entries) {
    if (!file.endsWith('.sql')) continue;
    const match = MIGRATION_FILE.exec(file);
    if (!match) {
      throw new Error(`Некорректное имя миграции: ${file}. Ожидается NNN_name.sql.`);
    }
    const contents = await readFile(path.join(dir, file));
    migrations.push({
      version: String(Number(match[1])),
      name: match[2],
      file,
      sql: contents.toString('utf8'),
      checksum: checksumOf(contents),
    });
  }

  migrations.sort((a, b) => Number(a.version) - Number(b.version));
  for (let i = 1; i < migrations.length; i += 1) {
    if (migrations[i - 1].version === migrations[i].version) {
      throw new Error(
        `Дублируется номер миграции ${migrations[i].version}: ` +
          `${migrations[i - 1].file} и ${migrations[i].file}.`,
      );
    }
  }
  return migrations;
}

// Применённая миграция неизменяема: файл обязан существовать с тем же checksum.
function assertAppliedUnchanged(migrations, rows) {
  const files = new Map(migrations.map((migration) => [migration.version, migration]));
  for (const row of rows) {
    const file = files.get(row.version);
    if (!file) {
      throw new Error(
        `Применённая миграция ${row.version}_${row.name} отсутствует в каталоге миграций.`,
      );
    }
    if (file.checksum !== row.checksum) {
      throw new Error(`Миграция ${file.file} изменена после применения.`);
    }
    if (file.name !== row.name) {
      throw new Error(`Миграция ${file.file} переименована после применения (${row.name} → ${file.name}).`);
    }
  }
}

async function applyOne(client, migration) {
  try {
    await client.query('BEGIN');
    await client.query(migration.sql);
    await client.query(
      'INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
      [migration.version, migration.name, migration.checksum],
    );
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Соединение уже потеряно; исходная ошибка важнее.
    }
    throw new Error(`Миграция ${migration.file} не применена: ${error.message}`, {
      cause: normalizeDatabaseError(error),
    });
  }
}

export async function runMigrations(pool, {
  dir = migrationsDir,
  onApply,
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
} = {}) {
  const lockTimeout = Number(lockTimeoutMs);
  if (!Number.isInteger(lockTimeout) || lockTimeout < 1) {
    throw new Error('lockTimeoutMs: ожидается целое число миллисекунд не меньше 1.');
  }

  const migrations = await readMigrations(dir);

  let client;
  try {
    client = await pool.connect();
  } catch (error) {
    throw normalizeDatabaseError(error);
  }

  let locked = false;
  try {
    // Ограничиваем только ожидание advisory lock. После получения блокировки
    // таймаут сбрасывается, чтобы не влиять на DDL самих миграций.
    let lockFailure;
    try {
      await client.query(`SET lock_timeout = ${lockTimeout}`);
      try {
        await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
        locked = true;
      } catch (error) {
        lockFailure = error;
      }
    } finally {
      try {
        await client.query('RESET lock_timeout');
      } catch (error) {
        if (!lockFailure) throw error;
      }
    }

    if (lockFailure) {
      if (lockFailure.code === '55P03') {
        throw new Error(
          `Не удалось получить блокировку миграций за ${lockTimeout} мс: ` +
            'другой runner ещё работает.',
          { cause: normalizeDatabaseError(lockFailure) },
        );
      }
      throw lockFailure;
    }

    await client.query(CREATE_TABLE);
    const { rows } = await client.query(
      'SELECT version, name, checksum FROM public.schema_migrations ORDER BY version::bigint',
    );
    assertAppliedUnchanged(migrations, rows);

    const applied = new Set(rows.map((row) => row.version));
    const maxApplied = rows.reduce((max, row) => Math.max(max, Number(row.version)), 0);

    // Новая миграция не может быть старше уже применённой: иначе она
    // применится поверх более новой схемы вопреки «только вперёд».
    for (const migration of migrations) {
      if (applied.has(migration.version)) continue;
      if (Number(migration.version) < maxApplied) {
        throw new Error(
          `Миграция ${migration.file} старше применённой версии ${maxApplied}; ` +
            'порядок миграций нарушен.',
        );
      }
    }

    const done = [];
    for (const migration of migrations) {
      if (applied.has(migration.version)) continue;
      await applyOne(client, migration);
      done.push(migration.version);
      try {
        onApply?.(migration);
      } catch {
        // Наблюдатель не должен ломать уже применённую миграцию.
      }
    }

    return { applied: done, total: migrations.length };
  } catch (error) {
    throw normalizeDatabaseError(error);
  } finally {
    let releaseError;
    if (locked) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
      } catch (error) {
        // Соединение потеряно или unlock не удался: клиент нельзя возвращать
        // в пул с возможным удержанием session-level блокировки.
        releaseError = normalizeDatabaseError(error);
      }
    }
    client.release(releaseError);
  }
}
