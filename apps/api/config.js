// Конфигурация сервера из env с валидацией на старте.
// Секреты MAX_BOT_TOKEN/MAX_CHAT_ID живут только в окружении (.env, права 600)
// и не логируются целиком. MAX_API_BASE фиксирован в max.js, в env не выносится.

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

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

  // Перевод строки в токене — инъекция заголовка; проверяем до trim.
  const rawToken = String(env.MAX_BOT_TOKEN || '');
  if (/[\r\n]/.test(rawToken)) {
    throw new Error('MAX_BOT_TOKEN не должен содержать переводы строки.');
  }
  const maxToken = rawToken.trim();

  // ID канала — строка, не Number: int64 не переживает приведение к числу.
  // Нечисловой ID считаем ненастроенным каналом (maxConfigured === false).
  let maxChatId = String(env.MAX_CHAT_ID || '').trim();
  if (maxChatId) {
    if (/^-?\d{1,19}$/.test(maxChatId)) {
      const value = BigInt(maxChatId);
      if (value < INT64_MIN || value > INT64_MAX) {
        throw new Error('MAX_CHAT_ID вне диапазона int64.');
      }
    } else {
      maxChatId = '';
    }
  }

  const maxMinIntervalMs = readInt(env, 'MAX_MIN_INTERVAL_MS', 600, 600);
  const maxQueueLimit = readInt(env, 'MAX_QUEUE_LIMIT', 20, 1, 100);
  const maxQueueWaitMs = readInt(env, 'MAX_QUEUE_WAIT_MS', 10000, 1000, 15000);
  const maxRequestTimeoutMs = readInt(env, 'MAX_REQUEST_TIMEOUT_MS', 10000, 1000, 20000);
  // Ожидание в очереди + запрос должны укладываться в клиентский таймаут 25 с.
  if (maxQueueWaitMs + maxRequestTimeoutMs >= 25000) {
    throw new Error('MAX_QUEUE_WAIT_MS + MAX_REQUEST_TIMEOUT_MS должны быть меньше 25000 мс.');
  }

  const trustProxy = env.TRUST_PROXY === '1';
  const rateLimitMax = readInt(env, 'RATE_LIMIT_MAX', 20, 1, 100);
  const rateLimitWindowMs = readInt(env, 'RATE_LIMIT_WINDOW_MS', 600000, 60000, 3600000);

  const maxConfigured = Boolean(maxToken && maxChatId);

  return {
    port,
    host,
    publicDir,
    nodeEnv,
    siteOrigin,
    maxToken,
    maxChatId,
    maxMinIntervalMs,
    maxQueueLimit,
    maxQueueWaitMs,
    maxRequestTimeoutMs,
    trustProxy,
    rateLimitMax,
    rateLimitWindowMs,
    maxConfigured,
  };
}