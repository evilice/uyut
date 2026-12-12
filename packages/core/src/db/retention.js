// SQL-доступ к политике хранения, данным и состоянию retention-джобы
// (US-24/T-02). Транзакции и решения — в services/retention.js.
import { normalizeDatabaseError } from './errors.js';

async function run(executor, text, params = []) {
  try {
    return await executor.query(text, params);
  } catch (error) {
    throw normalizeDatabaseError(error);
  }
}

const FINAL_REQUEST_STATUSES_SQL =
  "('declined', 'cancelled', 'completed', 'no_show')";
const ACTIVE_REQUEST_STATUSES_SQL =
  "('new', 'conflict', 'pending', 'confirmed')";

export async function loadRetentionPolicy(executor) {
  const { rows } = await run(
    executor,
    `SELECT data_type, retention::text AS retention, action, handler,
            basis, mechanism, approved_by, approved_at
       FROM retention_policy
      ORDER BY data_type`,
  );
  return rows.map((row) => ({
    dataType: row.data_type,
    retention: row.retention,
    action: row.action,
    handler: row.handler,
    basis: row.basis,
    mechanism: row.mechanism,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
  }));
}

// Cutoff считается в БД: интервал — календарный (12 месяцев), а не 365 дней.
// Cutoff по часам БД: аудит нельзя удалять по времени процесса, иначе
// рассинхрон часов сработает как более мягкий cutoff и триггер отклонит
// операцию. Для заявок cutoff считается от переданного now (тесты/операции).
export async function loadCurrentRetentionCutoff(executor, dataType) {
  const { rows } = await run(
    executor,
    `SELECT (now() - retention) AS cutoff
       FROM retention_policy
      WHERE data_type = $1 AND retention IS NOT NULL`,
    [dataType],
  );
  return rows[0]?.cutoff ?? null;
}

export async function loadRetentionCutoff(executor, dataType, now) {
  const { rows } = await run(
    executor,
    `SELECT ($1::timestamptz - retention) AS cutoff
       FROM retention_policy
      WHERE data_type = $2 AND retention IS NOT NULL`,
    [now, dataType],
  );
  return rows[0]?.cutoff ?? null;
}

export async function countEligibleRequests(executor, cutoff) {
  const { rows } = await run(
    executor,
    `SELECT count(*)::int AS n
       FROM requests
      WHERE status IN ${FINAL_REQUEST_STATUSES_SQL}
        AND updated_at < $1::timestamptz
        AND greatest(updated_at, desired_start_at) < $1::timestamptz`,
    [cutoff],
  );
  return rows[0].n;
}

export async function countActiveRequests(executor, cutoff) {
  const { rows } = await run(
    executor,
    `SELECT count(*)::int AS n
       FROM requests
      WHERE status IN ${ACTIVE_REQUEST_STATUSES_SQL}
        AND greatest(updated_at, desired_start_at) < $1::timestamptz`,
    [cutoff],
  );
  return rows[0].n;
}

export async function selectEligibleRequestBatch(executor, { cutoff, limit }) {
  const { rows } = await run(
    executor,
    `SELECT id, status, version, updated_at
       FROM requests
      WHERE status IN ${FINAL_REQUEST_STATUSES_SQL}
        AND updated_at < $1::timestamptz
        AND greatest(updated_at, desired_start_at) < $1::timestamptz
      ORDER BY updated_at, id
      LIMIT $2
      FOR UPDATE SKIP LOCKED`,
    [cutoff, limit],
  );
  return rows;
}

export async function anonymizeRequestBatch(
  executor,
  { ids, clientName, contactValue },
) {
  const { rows } = await run(
    executor,
    `UPDATE requests
        SET client_name = $2,
            contact_value = $3,
            comment = NULL,
            address = NULL,
            payload = '{}'::jsonb,
            version = version + 1
      WHERE id = ANY($1::uuid[])
      RETURNING id, number, status, version`,
    [ids, clientName, contactValue],
  );
  return rows;
}

const FINAL_BOOKING_STATUSES_SQL =
  "('declined', 'cancelled', 'completed', 'no_show')";
const ACTIVE_BOOKING_STATUSES_SQL = "('pending', 'confirmed')";

// Единственные ПДн брони — адрес выезда; бронь без адреса обезличивать
// нечего, и в отчёт она не попадает. Срок считается от конца мероприятия
// и последнего изменения, как у заявок.
export async function countEligibleBookings(executor, cutoff) {
  const { rows } = await run(
    executor,
    `SELECT count(*)::int AS n
       FROM bookings
      WHERE status IN ${FINAL_BOOKING_STATUSES_SQL}
        AND address IS NOT NULL
        AND updated_at < $1::timestamptz
        AND greatest(updated_at, ends_at) < $1::timestamptz`,
    [cutoff],
  );
  return rows[0].n;
}

export async function countActiveBookings(executor, cutoff) {
  const { rows } = await run(
    executor,
    `SELECT count(*)::int AS n
       FROM bookings
      WHERE status IN ${ACTIVE_BOOKING_STATUSES_SQL}
        AND greatest(updated_at, ends_at) < $1::timestamptz`,
    [cutoff],
  );
  return rows[0].n;
}

export async function selectEligibleBookingBatch(executor, { cutoff, limit }) {
  const { rows } = await run(
    executor,
    `SELECT id, status, version, updated_at
       FROM bookings
      WHERE status IN ${FINAL_BOOKING_STATUSES_SQL}
        AND address IS NOT NULL
        AND updated_at < $1::timestamptz
        AND greatest(updated_at, ends_at) < $1::timestamptz
      ORDER BY updated_at, id
      LIMIT $2
      FOR UPDATE SKIP LOCKED`,
    [cutoff, limit],
  );
  return rows;
}

export async function anonymizeBookingBatch(executor, { ids }) {
  const { rows } = await run(
    executor,
    `UPDATE bookings
        SET address = NULL,
            version = version + 1
      WHERE id = ANY($1::uuid[])
      RETURNING id, status, version`,
    [ids],
  );
  return rows;
}

export async function countAuditBefore(executor, cutoff) {
  const { rows } = await run(
    executor,
    'SELECT count(*)::int AS n FROM audit_events WHERE created_at < $1::timestamptz',
    [cutoff],
  );
  return rows[0].n;
}

// Cutoff выставляется transaction-local: триггер audit_events пропускает
// DELETE только для строк старше него. Без настройки DELETE запрещён.
export async function setAuditRetentionCutoff(executor, cutoff) {
  await run(executor, `SELECT set_config('uyut.audit_retention_before', $1, true)`, [
    cutoff.toISOString(),
  ]);
}

export async function deleteAuditBatch(executor, { cutoff, limit }) {
  const { rows } = await run(
    executor,
    `DELETE FROM audit_events
      WHERE id IN (
        SELECT id
          FROM audit_events
         WHERE created_at < $1::timestamptz
         ORDER BY created_at, id
         LIMIT $2
      )
      RETURNING id`,
    [cutoff, limit],
  );
  return rows.length;
}

export async function countExpiredIdempotencyKeys(executor, now) {
  const { rows } = await run(
    executor,
    'SELECT count(*)::int AS n FROM idempotency_keys WHERE expires_at <= $1::timestamptz',
    [now],
  );
  return rows[0].n;
}

export async function deleteExpiredIdempotencyKeysBatch(executor, { now, limit }) {
  const { rows } = await run(
    executor,
    `WITH batch AS (
       SELECT scope, key
         FROM idempotency_keys
        WHERE expires_at <= $1::timestamptz
        ORDER BY expires_at
        LIMIT $2
        FOR UPDATE SKIP LOCKED
     )
     DELETE FROM idempotency_keys AS key
      USING batch
      WHERE key.scope = batch.scope AND key.key = batch.key
      RETURNING key.scope, key.key`,
    [now, limit],
  );
  return rows.length;
}

export async function recordRetentionState(executor, {
  startedAt,
  finishedAt,
  status,
  report,
  errorCode = null,
}) {
  await run(
    executor,
    `INSERT INTO retention_state (
       id, started_at, finished_at, status, report, error_code
     ) VALUES (1, $1, $2, $3, $4::jsonb, $5)
     ON CONFLICT (id) DO UPDATE
       SET started_at = EXCLUDED.started_at,
           finished_at = EXCLUDED.finished_at,
           status = EXCLUDED.status,
           report = EXCLUDED.report,
           error_code = EXCLUDED.error_code`,
    [
      startedAt,
      finishedAt,
      status,
      JSON.stringify(report ?? {}),
      errorCode,
    ],
  );
}

export async function getRetentionState(executor) {
  const { rows } = await run(
    executor,
    `SELECT started_at, finished_at, status, report, error_code
       FROM retention_state
      WHERE id = 1`,
  );
  const row = rows[0];
  if (!row) return null;
  return {
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    status: row.status,
    report: row.report,
    errorCode: row.error_code,
  };
}
