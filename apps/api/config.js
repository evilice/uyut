// Конфигурация сервера из env с валидацией на старте.
// Секреты MAX_BOT_TOKEN/MAX_CHAT_ID живут только в окружении (.env, права 600)
// и не логируются целиком. MAX_API_BASE фиксирован в packages/max/src/client.js, в env не
// выносится; MAX-часть общая с worker (packages/max/src/config.js).
import { loadMaxConfig } from '../../packages/max/src/config.js';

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

  // Без DATABASE_URL сервер отдаёт статику и health, а приём заявок
  // отвечает 503: пул не создаётся и процесс не падает на старте.
  const databaseUrl = String(env.DATABASE_URL || '').trim();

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
  };
}
