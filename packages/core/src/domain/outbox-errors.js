// Классификация ошибок доставки outbox (US-05/T-03).
//
// Worker не знает про MAX: адаптер T-04 передаёт технический код и, если
// известно, retryable/status. Неизвестная ошибка считается временной, чтобы
// at-least-once не терял событие; maxAttempts и dead-letter ограничивают цикл.
//
// В last_error и метрики попадает только нормализованный код из allowlist: без
// message, payload, токена и ПДн. Неизвестное значение сводится к "unknown",
// чтобы произвольный error.code/name не попал в append-only аудит.

const RETRYABLE_CODES = new Set([
  'timeout',
  'network',
  'delivery',
  'queue_timeout',
  'queue_full',
  'shutdown',
  'econnreset',
  'econnrefused',
  'etimedout',
  'enotfound',
  'eai_again',
  'epipe',
  'und_err_connect_timeout',
  'max_delivery',
  'max_queue_timeout',
  'max_queue_full',
]);

const PERMANENT_CODES = new Set([
  'payload',
  'access',
  'too_long',
  'auth',
  'forbidden',
  'not_found',
  'request_missing',
  'unsupported_type',
  'invalid_payload',
  'max_payload',
  'max_access',
  'max_auth',
  'max_config',
  'max_too_long',
]);

// Технические коды самого worker'а и имена известных классов ошибок. Имена
// сохраняются для наблюдаемости, но только из этого списка.
const INTERNAL_CODES = new Set([
  'attempts_exhausted',
  'state_write',
  'error',
  'typeerror',
  'unknown',
  'database',
  'databaseerror',
  'db_unavailable',
  'maxdeliveryerror',
  'maxnotconfigurederror',
]);

const KNOWN_CODES = new Set([
  ...RETRYABLE_CODES,
  ...PERMANENT_CODES,
  ...INTERNAL_CODES,
]);

const CODE_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const STATUS_RE = /^\d{3}$/;

function codeFrom(error) {
  const value = error?.code ?? error?.name ?? 'unknown';
  if (value === null || value === undefined) return 'unknown';
  const text = String(value).trim();
  if (text === '') return 'unknown';
  if (CODE_RE.test(text)) return text.toLowerCase();
  return 'unknown';
}

function statusFrom(error) {
  const direct = Number(error?.status ?? error?.statusCode);
  if (Number.isInteger(direct) && direct >= 100 && direct <= 599) return direct;

  // Адаптер может передать HTTP-код только в code: 403 или 'http_403'.
  const raw = String(error?.code ?? '').trim();
  const match = /^(?:http_)?(\d{3})$/i.exec(raw);
  if (match) {
    const status = Number(match[1]);
    if (status >= 100 && status <= 599) return status;
  }
  return null;
}

export function normalizeOutboxErrorCode(error) {
  const status = statusFrom(error);
  if (status !== null) return `http_${status}`;
  const code = codeFrom(error);
  // Совместимость с существующим клиентом MAX: отсутствующий токен/канал —
  // постоянная ошибка конфигурации, а не временный сбой доставки.
  if (code === 'maxnotconfigurederror') return 'max_config';
  return KNOWN_CODES.has(code) ? code : 'unknown';
}

export function isKnownOutboxErrorCode(code) {
  return (
    typeof code === 'string' &&
    (KNOWN_CODES.has(code) || /^http_[1-5]\d{2}$/.test(code))
  );
}

// Возвращает { retryable, code }. Явный error.retryable главнее кода/статуса:
// адаптер T-04 знает семантику MAX лучше, чем общая таблица.
export function classifyOutboxError(error) {
  const code = normalizeOutboxErrorCode(error);
  if (typeof error?.retryable === 'boolean') {
    return { retryable: error.retryable, code };
  }

  const status = statusFrom(error);
  if (status !== null && status >= 400) {
    // 408/425 — временные; остальные 4xx постоянные, 5xx временные.
    return {
      retryable: status === 408 || status === 425 || status === 429 || status >= 500,
      code,
    };
  }

  if (PERMANENT_CODES.has(code)) return { retryable: false, code };
  if (RETRYABLE_CODES.has(code)) return { retryable: true, code };
  return { retryable: true, code };
}
