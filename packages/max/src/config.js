// Конфигурация клиента MAX из env (общая для API и worker).
//
// Секреты MAX_BOT_TOKEN/MAX_CHAT_ID живут только в окружении (.env, права 600)
// и не логируются. MAX_API_BASE фиксирован в client.js, в env не выносится.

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

export function loadMaxConfig(env = process.env) {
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

  return {
    maxToken,
    maxChatId,
    maxMinIntervalMs,
    maxQueueLimit,
    maxQueueWaitMs,
    maxRequestTimeoutMs,
    maxConfigured: Boolean(maxToken && maxChatId),
  };
}
