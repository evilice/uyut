// Единый формат ошибок слоя БД.
// apps/* переводят code в HTTP-статусы: DB_UNAVAILABLE → 503, PG_23505 → 409.
// В message нет SQL, параметров и значений — только действие и код.

// Сетевые сбои и коды PostgreSQL класса 08 / недоступности сервера.
const UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '53300', // too_many_connections
]);

// pg-pool не всегда даёт code: таймаут выдачи соединения и обрыв сокета —
// обычные Error. Без этих сообщений такой сбой уходил бы в 500 вместо 503.
// «timeout exceeded when trying to connect» — исчерпан пул/истёк
// connectionTimeoutMillis; соединение с БД в этот момент недоступно.
const UNAVAILABLE_MESSAGE =
  /(Connection terminated (due to connection timeout|unexpectedly)|timeout exceeded when trying to connect)/i;

export class DatabaseError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message);
    this.name = 'DatabaseError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

export class DatabaseUnavailableError extends DatabaseError {
  constructor(cause) {
    super('DB_UNAVAILABLE', 'База данных недоступна.', { cause });
    this.name = 'DatabaseUnavailableError';
  }
}

export function isDatabaseError(error) {
  return error instanceof DatabaseError;
}

export function isDatabaseUnavailable(error) {
  return error instanceof DatabaseError && error.code === 'DB_UNAVAILABLE';
}

// Приводит ошибки pg/сети к DatabaseError. Ошибки домена (валидация,
// конфликт состояния) проходят без изменений: их нельзя выдавать за сбой БД.
export function normalizeDatabaseError(error) {
  if (error instanceof DatabaseError) return error;

  const code = typeof error?.code === 'string' ? error.code : '';
  const message = typeof error?.message === 'string' ? error.message : '';
  if (UNAVAILABLE_CODES.has(code) || code.startsWith('08') || UNAVAILABLE_MESSAGE.test(message)) {
    return new DatabaseUnavailableError(error);
  }

  // Пятизначный код PostgreSQL (23505, 40001, ...). Оригинал остаётся в cause:
  // сервисы могут разобрать detail, но наружу он не отдаётся.
  if (/^[0-9A-Z]{5}$/.test(code)) {
    return new DatabaseError(`PG_${code}`, 'Ошибка запроса к базе данных.', { cause: error });
  }

  return error;
}
