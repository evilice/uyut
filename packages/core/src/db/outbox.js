// Producer outbox (US-05/T-02).
//
// Событие пишется только клиентом из withTransaction: изменение домена и его
// событие коммитятся или откатываются вместе. Producer не отправляет сообщения
// сам и не знает про MAX — это работа worker'а (T-03/T-04).
//
// Повтор с тем же dedupe_key — не ошибка и не второе событие: INSERT ... ON
// CONFLICT DO NOTHING возвращает null. dedupe_key описывает бизнес-факт, а не
// попытку доставки.
import { normalizeOutboxEvent } from '../domain/outbox-events.js';
import { normalizeDatabaseError } from './errors.js';
import { mapOutboxEvent } from './mappers.js';
import { TRANSACTION } from './pool.js';

// Ошибки записи в очередь считаются в процессе по техническому коду ошибки:
// без SQL, значений и ПДн. Счётчик кумулятивный с момента старта процесса;
// экспорт и сброс — вместе с метриками US-23/T-04.
const writeErrors = new Map();

function recordWriteError(error) {
  const code =
    typeof error?.code === 'string' && error.code !== ''
      ? error.code
      : typeof error?.name === 'string' && error.name !== ''
        ? error.name
        : 'unknown';
  writeErrors.set(code, (writeErrors.get(code) ?? 0) + 1);
}

export function getOutboxWriteErrors() {
  return [...writeErrors]
    .map(([code, errors]) => ({ code, errors }))
    .sort((left, right) => left.code.localeCompare(right.code));
}

export async function enqueueOutbox(client, event) {
  if (!client || typeof client.query !== 'function') {
    throw new TypeError('enqueueOutbox: нужен клиент транзакции (client из withTransaction).');
  }
  // Пул тоже умеет query, но выполнит INSERT вне транзакции изменения.
  if (client[TRANSACTION] !== true) {
    throw new TypeError(
      'enqueueOutbox: нужен клиент из withTransaction; вне транзакции событие не пишется.',
    );
  }

  const normalized = normalizeOutboxEvent(event);

  try {
    const { rows } = await client.query(
      `INSERT INTO outbox_events (
         type, version, payload, dedupe_key, occurred_at
       )
       VALUES ($1, $2, $3::jsonb, $4, $5::timestamptz)
       ON CONFLICT (dedupe_key) DO NOTHING
       RETURNING id, type, version, payload, status, attempts, next_attempt_at,
                 last_error, dedupe_key, occurred_at, created_at, sent_at`,
      [
        normalized.type,
        normalized.version,
        JSON.stringify(normalized.payload),
        normalized.dedupeKey,
        normalized.occurredAt,
      ],
    );
    return rows[0] ? mapOutboxEvent(rows[0]) : null;
  } catch (error) {
    const normalized = normalizeDatabaseError(error);
    recordWriteError(normalized);
    throw normalized;
  }
}
