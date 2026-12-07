// Конфигурация сервера из env с валидацией на старте.
// Секреты MAX_BOT_TOKEN/MAX_CHAT_ID живут только в окружении (.env, права 600)
// и не логируются целиком. MAX_API_BASE фиксирован в packages/max/src/client.js, в env не
// выносится; MAX-часть общая с worker (packages/max/src/config.js).
import { loadMaxConfig } from '../../packages/max/src/config.js';
import { validateDatabaseUrl } from '../../packages/core/src/db/pool.js';
import { assertAppRoleDatabaseUrl } from '../../packages/core/src/db/app-url.js';

// Целое число из env в диапазоне [min, max]; max не задан — только нижняя граница.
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

export function loadConfig(env = process.env) {
  const port = readInt(env, 'PORT', 3000, 1, 65535);
  const host = env.HOST || '127.0.0.1';
  // PUBLIC_DIR задают npm-скрипты (apps/web) и docker-compose (/app/public);
  // fallback на cwd оставлен для тестов и ручных запусков.
  const publicDir = env.PUBLIC_DIR || process.cwd();
  const nodeEnv = env.NODE_ENV || 'development';

  // Сохраняем url.origin — без пути и trailing slash.
  let siteOrigin = '';
  let originProtocol = '';
  if (env.SITE_ORIGIN) {
    let url;
    try {
      url = new URL(env.SITE_ORIGIN);
    } catch {
      throw new Error('SITE_ORIGIN: ожидается корректный URL, например https://uyutengels.ru.');
    }
    siteOrigin = url.origin;
    originProtocol = url.protocol;
  }
  if (nodeEnv === 'production') {
    if (!siteOrigin) {
      throw new Error('SITE_ORIGIN обязателен в production.');
    }
    if (originProtocol !== 'https:') {
      throw new Error('SITE_ORIGIN в production должен использовать https.');
    }
  }

  const trustProxy = env.TRUST_PROXY === '1';
  const rateLimitMax = readInt(env, 'RATE_LIMIT_MAX', 20, 1, 100);
  const rateLimitWindowMs = readInt(env, 'RATE_LIMIT_WINDOW_MS', 600000, 60000, 3600000);

  // Без базы сервер отдаёт статику и health, а приём заявок отвечает 503:
  // пул не создаётся и процесс не падает на старте.
  //
  // TD-006: приложение обязано ходить ролью uyut_app. В Docker compose задаёт
  // обе переменные одинаковой ролью (DATABASE_URL — для отката на предыдущий
  // образ), а на хосте APP_DATABASE_URL приходит из .env. В production
  // отсутствие APP_DATABASE_URL при настроенной БД — ошибка старта, иначе
  // приложение молча подключилось бы владельцем схемы.
  const appDatabaseUrl = String(env.APP_DATABASE_URL || '').trim();
  const databaseUrl = appDatabaseUrl || String(env.DATABASE_URL || '').trim();
  if (nodeEnv === 'production' && databaseUrl && !appDatabaseUrl) {
    throw new Error(
      'APP_DATABASE_URL обязателен в production: приложение подключается ролью uyut_app, а не владельцем схемы.',
    );
  }
  // Заданная строка валидируется сразу (TD-023): опечатка падает на старте,
  // значение в сообщении не раскрывается.
  if (databaseUrl) {
    validateDatabaseUrl(databaseUrl, appDatabaseUrl ? 'APP_DATABASE_URL' : 'DATABASE_URL');
  }
  // TD-006: в production APP_DATABASE_URL должен вести именно ролью uyut_app,
  // а не владельцем. Проверяются и username в URL, и все query-параметры user:
  // pg/libpq позволяют переопределить пользователя в строке подключения.
  if (nodeEnv === 'production' && appDatabaseUrl) {
    assertAppRoleDatabaseUrl(appDatabaseUrl);
  }

  // Пороги /api/ready (US-23/T-03): свежесть heartbeat, переполнение и lag
  // очереди. Значения по умолчанию покрывают один worker с heartbeat 30 с.
  // READY_HEARTBEAT_MAX_AGE_MS=0 отключает проверку свежести worker
  // (согласуется с OUTBOX_HEARTBEAT_MS=0 у worker'а).
  const readyHeartbeatMaxAgeMs = readInt(env, 'READY_HEARTBEAT_MAX_AGE_MS', 90000, 0, 3600000);
  const readyOutboxMaxPending = readInt(env, 'READY_OUTBOX_MAX_PENDING', 1000, 1, 1000000);
  const readyOutboxMaxLagSec = readInt(env, 'READY_OUTBOX_MAX_LAG_SEC', 900, 1, 86400);

  // Метрики (US-23/T-04): endpoint закрыт, пока METRICS_TOKEN не задан.
  // Токен — секрет: в сообщение об ошибке его значение не попадает.
  const metricsToken = String(env.METRICS_TOKEN || '').trim();
  if (metricsToken && (metricsToken.length < 16 || /\s/.test(metricsToken))) {
    throw new Error('METRICS_TOKEN: ожидается не менее 16 символов без пробелов.');
  }
  const metricsTtlMs = readInt(env, 'METRICS_TTL_MS', 5000, 0, 60000);
  const metricsDiskPath = String(env.METRICS_DISK_PATH || '').trim() || publicDir;
  const metricsBackupDir = String(env.METRICS_BACKUP_DIR || env.BACKUP_DIR || '').trim();

  return {
    port,
    host,
    publicDir,
    nodeEnv,
    siteOrigin,
    databaseUrl,
    ...loadMaxConfig(env),
    trustProxy,
    rateLimitMax,
    rateLimitWindowMs,
    readyHeartbeatMaxAgeMs,
    readyOutboxMaxPending,
    readyOutboxMaxLagSec,
    metricsToken,
    metricsTtlMs,
    metricsDiskPath,
    metricsBackupDir,
  };
}
