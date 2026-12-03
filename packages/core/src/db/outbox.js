// Producer outbox (US-05/T-02).
//
// Событие пишется только клиентом из withTransaction: изменение домена и его
// событие коммитятся или откатываются вместе. Producer не отправляет сообщения
// сам и не знает про MAX — это работа worker'а (T-03/T-04).
//
// Повтор с тем же dedupe_key — не ошибка и не второе событие: INSERT ... ON
// CONFLICT DO NOTHING возвращает null. dedupe_key описывает бизнес-факт, а не
// попытку доставки.
import { isKnownOutboxErrorCode } from '../domain/outbox-errors.js';
import { normalizeOutboxEvent } from '../domain/outbox-events.js';
import { normalizeDatabaseError } from './errors.js';
import { mapOutboxEvent } from './mappers.js';
import { query, TRANSACTION } from './pool.js';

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
       RETURNING id, type, version, payload, status, attempts, claim_seq,
                 next_attempt_at, last_error, dedupe_key, occurred_at,
                 created_at, sent_at`,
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

const OUTBOX_COLUMNS = `id, type, version, payload, status, attempts, claim_seq,
                        next_attempt_at, last_error, dedupe_key, occurred_at,
                        created_at, sent_at`;
const CLAIMED_COLUMNS = OUTBOX_COLUMNS.split(',')
  .map((column) => `event.${column.trim()}`)
  .join(', ');
const TECH_CODE_RE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const MAX_LEASE_MS = 3_600_000;

function requireLease(value, field) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_LEASE_MS) {
    throw new TypeError(`claimOutboxBatch: ${field} должен быть целым числом от 1 до ${MAX_LEASE_MS}.`);
  }
}

function requireTechnicalCode(code, caller) {
  if (typeof code !== 'string' || !TECH_CODE_RE.test(code) || !isKnownOutboxErrorCode(code)) {
    throw new TypeError(`${caller}: code должен быть техническим кодом из allowlist.`);
  }
}

function requireClaimSeq(claimSeq, caller) {
  if (!Number.isInteger(claimSeq) || claimSeq < 1) {
    throw new TypeError(`${caller}: claimSeq должен быть целым числом >= 1.`);
  }
}


// Забирает пачку готовых событий для worker'а одной транзакцией.
//
// Строки блокируются FOR UPDATE SKIP LOCKED, поэтому два worker'а не возьмут
// одно событие. next_attempt_at на время обработки становится сроком аренды:
// пока он в будущем, другой процесс событие не увидит. Если worker упал, по
// истечении аренды событие снова готово к попытке. attempts растёт при каждом
// захвате — это счётчик попыток доставки, а не отправок.
export async function claimOutboxBatch(
  client,
  { limit = 20, now = new Date(), leaseMs = 60_000 } = {},
) {
  if (!client || typeof client.query !== 'function') {
    throw new TypeError('claimOutboxBatch: нужен клиент PostgreSQL.');
  }
  if (client[TRANSACTION] !== true) {
    throw new TypeError('claimOutboxBatch: нужен клиент из withTransaction.');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new TypeError('claimOutboxBatch: limit должен быть целым числом от 1 до 1000.');
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new TypeError('claimOutboxBatch: now должен быть Date.');
  }
  requireLease(leaseMs, 'leaseMs');

  const { rows } = await client.query(
    `WITH due AS (
       SELECT id
         FROM outbox_events
        WHERE status IN ('pending', 'failed')
          AND next_attempt_at <= $1::timestamptz
        ORDER BY next_attempt_at, created_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT $2
     ),
     claimed AS (
       UPDATE outbox_events AS event
          SET attempts = event.attempts + 1,
              claim_seq = event.claim_seq + 1,
              next_attempt_at = $1::timestamptz + ($3::int * interval '1 millisecond')
         FROM due
        WHERE event.id = due.id
       RETURNING ${CLAIMED_COLUMNS}
     )
     SELECT * FROM claimed ORDER BY created_at, id`,
    [now.toISOString(), limit, leaseMs],
  );
  return rows.map(mapOutboxEvent);
}

// Успешная доставка: payload больше не нужен, метаданные события остаются.
// claimSeq — fencing: если аренда истекла и событие уже забрал другой worker,
// старый worker не перезапишет чужое состояние. В отличие от attempts,
// claim_seq не сбрасывается ручным повтором dead-letter.
export async function markOutboxSent(executor, id, { now = new Date(), claimSeq } = {}) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new TypeError('markOutboxSent: now должен быть Date.');
  }
  requireClaimSeq(claimSeq, 'markOutboxSent');
  const { rows } = await query(
    executor,
    `UPDATE outbox_events
        SET status = 'sent',
            sent_at = $1::timestamptz,
            payload = '{}'::jsonb,
            last_error = NULL
      WHERE id = $2
        AND claim_seq = $3
        AND status IN ('pending', 'failed')
      RETURNING ${OUTBOX_COLUMNS}`,
    [now.toISOString(), id, claimSeq],
  );
  return rows[0] ? mapOutboxEvent(rows[0]) : null;
}

// Временная ошибка: событие вернётся не раньше nextAttemptAt. last_error —
// только технический код, без текста исключения и секретов.
export async function markOutboxFailed(executor, id, { code, nextAttemptAt, claimSeq }) {
  requireTechnicalCode(code, 'markOutboxFailed');
  if (!(nextAttemptAt instanceof Date) || !Number.isFinite(nextAttemptAt.getTime())) {
    throw new TypeError('markOutboxFailed: nextAttemptAt должен быть Date.');
  }
  requireClaimSeq(claimSeq, 'markOutboxFailed');
  const { rows } = await query(
    executor,
    `UPDATE outbox_events
        SET status = 'failed',
            last_error = $1,
            next_attempt_at = $2::timestamptz
      WHERE id = $3
        AND claim_seq = $4
        AND status IN ('pending', 'failed')
      RETURNING ${OUTBOX_COLUMNS}`,
    [code, nextAttemptAt.toISOString(), id, claimSeq],
  );
  return rows[0] ? mapOutboxEvent(rows[0]) : null;
}

// Постоянная ошибка или исчерпание попыток: событие больше не выбирается
// автоматически. Повтор — только вручную (dead-letter). claimSeq — fencing.
export async function markOutboxDead(executor, id, { code, claimSeq }) {
  requireTechnicalCode(code, 'markOutboxDead');
  requireClaimSeq(claimSeq, 'markOutboxDead');
  const { rows } = await query(
    executor,
    `UPDATE outbox_events
        SET status = 'dead',
            last_error = $1
      WHERE id = $2
        AND claim_seq = $3
        AND status IN ('pending', 'failed')
      RETURNING ${OUTBOX_COLUMNS}`,
    [code, id, claimSeq],
  );
  return rows[0] ? mapOutboxEvent(rows[0]) : null;
}

// Продление аренды непосредственно перед доставкой. Если строку уже забрал
// другой worker (claim_seq изменился) или она больше не активна, возвращает
// false: старый worker не должен вызывать deliver.
export async function renewOutboxClaim(
  client,
  id,
  { claimSeq, now = new Date(), leaseMs = 60_000 } = {},
) {
  if (!client || typeof client.query !== 'function') {
    throw new TypeError('renewOutboxClaim: нужен клиент PostgreSQL.');
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new TypeError('renewOutboxClaim: now должен быть Date.');
  }
  requireLease(leaseMs, 'leaseMs');
  requireClaimSeq(claimSeq, 'renewOutboxClaim');
  const { rows } = await client.query(
    `UPDATE outbox_events
        SET next_attempt_at = $1::timestamptz + ($2::int * interval '1 millisecond')
      WHERE id = $3
        AND claim_seq = $4
        AND status IN ('pending', 'failed')
      RETURNING id`,
    [now.toISOString(), leaseMs, id, claimSeq],
  );
  return rows.length === 1;
}

// Ручной разбор dead-letter. Сначала строка блокируется, чтобы два оператора
// не перевели её в работу одновременно; статус проверяет сервис.
export async function lockOutboxEventById(client, id) {
  if (!client || typeof client.query !== 'function') {
    throw new TypeError('lockOutboxEventById: нужен клиент PostgreSQL.');
  }
  if (client[TRANSACTION] !== true) {
    throw new TypeError('lockOutboxEventById: нужен клиент из withTransaction.');
  }
  const { rows } = await client.query(
    `SELECT ${OUTBOX_COLUMNS}
       FROM outbox_events
      WHERE id = $1
      FOR UPDATE`,
    [id],
  );
  return rows[0] ? mapOutboxEvent(rows[0]) : null;
}

export async function requeueDeadOutboxEvent(client, id, { now = new Date() } = {}) {
  if (!client || typeof client.query !== 'function') {
    throw new TypeError('requeueDeadOutboxEvent: нужен клиент из withTransaction.');
  }
  if (client[TRANSACTION] !== true) {
    throw new TypeError('requeueDeadOutboxEvent: нужен клиент из withTransaction.');
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new TypeError('requeueDeadOutboxEvent: now должен быть Date.');
  }
  const { rows } = await client.query(
    `UPDATE outbox_events
        SET status = 'failed',
            attempts = 0,
            next_attempt_at = $1::timestamptz,
            last_error = NULL
      WHERE id = $2
        AND status = 'dead'
      RETURNING ${OUTBOX_COLUMNS}`,
    [now.toISOString(), id],
  );
  return rows[0] ? mapOutboxEvent(rows[0]) : null;
}
