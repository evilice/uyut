// Конфигурация worker'а из env. Секреты не логируются: DATABASE_URL и
// MAX_* живут только в окружении.
import { loadMaxConfig } from '../../packages/max/src/config.js';
import { validateDatabaseUrl } from '../../packages/core/src/db/pool.js';
import { assertAppRoleDatabaseUrl } from '../../packages/core/src/db/app-url.js';

function readInt(env, name, fallback, min, max) {
  const value = Number(env[name] ?? fallback);
  const ok =
    Number.isInteger(value) &&
    value >= min &&
    (max === undefined || value <= max);
  if (!ok) {
    const range = max === undefined ? `не меньше ${min}` : `от ${min} до ${max}`;
    throw new Error(`${name}: ожидается целое число ${range}.`);
  }
  return value;
}

export function loadWorkerConfig(env = process.env, { includeMax = true } = {}) {
  // TD-006: worker тоже ходит ролью приложения. DATABASE_URL оставлен для
  // совместимости со старым образом и локальными скриптами; в production
  // отсутствие APP_DATABASE_URL — ошибка старта, чтобы не подключиться
  // владельцем схемы.
  const appDatabaseUrl = String(env.APP_DATABASE_URL || '').trim();
  const databaseUrl = appDatabaseUrl || String(env.DATABASE_URL || '').trim();
  if (!databaseUrl) {
    throw new Error(
      'APP_DATABASE_URL обязателен для worker. В Docker его задаёт compose, локально — .env.',
    );
  }
  if (env.NODE_ENV === 'production' && !appDatabaseUrl) {
    throw new Error(
      'APP_DATABASE_URL обязателен для worker в production: роль uyut_app, а не владелец схемы.',
    );
  }
  // TD-023: опечатка в строке подключения падает на старте, без раскрытия значения.
  validateDatabaseUrl(databaseUrl, appDatabaseUrl ? 'APP_DATABASE_URL' : 'DATABASE_URL');
  // TD-006: в production worker ходит только ролью uyut_app, не владельцем.
  if (env.NODE_ENV === 'production' && appDatabaseUrl) {
    assertAppRoleDatabaseUrl(appDatabaseUrl);
  }

  const maxAttempts = readInt(env, 'OUTBOX_MAX_ATTEMPTS', 8, 1, 100);
  const retryBaseMs = readInt(env, 'OUTBOX_RETRY_BASE_MS', 1000, 1);
  const retryMaxMs = readInt(env, 'OUTBOX_RETRY_MAX_MS', 300000, retryBaseMs);
  const leaseMs = readInt(env, 'OUTBOX_LEASE_MS', 60000, 1000, 3600000);
  const pollIntervalMs = readInt(env, 'OUTBOX_POLL_MS', 1000, 1, 60000);

  return {
    databaseUrl,
    ...(includeMax ? loadMaxConfig(env) : {}),
    outbox: {
      pollIntervalMs,
      batchSize: readInt(env, 'OUTBOX_BATCH_SIZE', 20, 1, 1000),
      leaseMs,
      maxAttempts,
      retryBaseMs,
      retryMaxMs,
      heartbeatIntervalMs: readInt(env, 'OUTBOX_HEARTBEAT_MS', 30000, 0),
    },
  };
}
