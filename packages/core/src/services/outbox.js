// Минимальные метрики outbox для R1 (US-05/T-02/T-03).
//
// Источник истины — сама очередь: SQL-агрегат не требует отдельной
// инфраструктуры. Здесь видны созданные события по типам и распределение по
// статусам, lag, попытки и dead-letter. Экспорт и алерты — US-23/T-04.
import { appendAudit } from '../db/audit.js';
import {
  lockOutboxEventById,
  requeueDeadOutboxEvent,
} from '../db/outbox.js';
import { query, withTransaction } from '../db/pool.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEAD_LETTER_ROLES = new Set(['admin', 'owner']);
const DEFAULT_MAX_ATTEMPTS = 8;

function timestamp(value) {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : value;
}

export class OutboxServiceError extends Error {
  constructor(code, message, { status = 409 } = {}) {
    super(message);
    this.name = 'OutboxServiceError';
    this.code = code;
    this.status = status;
  }
}

function requireDate(value, field) {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError(`${field} должен быть Date.`);
  }
  return value;
}

function normalizeBoundary(value, field) {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new TypeError(`getOutboxStats: ${field} должен быть Date или ISO-датой.`);
  }
  return date.toISOString();
}

const STATS_SQL = `
  SELECT type, status, count(*)::int AS events
    FROM outbox_events
   WHERE ($1::timestamptz IS NULL OR created_at >= $1::timestamptz)
     AND ($2::timestamptz IS NULL OR created_at < $2::timestamptz)
   GROUP BY type, status
   ORDER BY type, status
`;

// Количество созданных событий за полуинтервал [from, to), разбивка по типу и
// статусу. Ошибка записи события откатывает всю транзакцию и видна вызывающему
// коду; её кумулятивный счётчик по техническому коду — getOutboxWriteErrors в
// packages/core/src/db/outbox.js.
export async function getOutboxStats(pool, { from = null, to = null } = {}) {
  if (!pool || typeof pool.query !== 'function') {
    throw new TypeError('getOutboxStats: нужен пул или клиент PostgreSQL.');
  }
  const fromIso = normalizeBoundary(from, 'from');
  const toIso = normalizeBoundary(to, 'to');
  if (fromIso !== null && toIso !== null && fromIso >= toIso) {
    throw new TypeError('getOutboxStats: from должен быть раньше to.');
  }

  const { rows } = await query(pool, STATS_SQL, [fromIso, toIso]);
  const byType = new Map();
  const byStatus = new Map();
  let total = 0;
  for (const row of rows) {
    total += row.events;
    byType.set(row.type, (byType.get(row.type) ?? 0) + row.events);
    byStatus.set(row.status, (byStatus.get(row.status) ?? 0) + row.events);
  }

  return {
    total,
    byType: [...byType].map(([type, events]) => ({ type, events })),
    byStatus: [...byStatus].map(([status, events]) => ({ status, events })),
    from: fromIso,
    to: toIso,
  };
}

const QUEUE_STATS_SQL = `
  SELECT
    count(*) FILTER (WHERE status = 'pending')::int AS pending,
    count(*) FILTER (WHERE status = 'failed')::int AS failed,
    count(*) FILTER (WHERE status = 'sent')::int AS sent,
    count(*) FILTER (WHERE status = 'dead')::int AS dead,
    count(*) FILTER (
      WHERE status IN ('pending', 'failed')
        AND next_attempt_at <= $1::timestamptz
    )::int AS due,
    count(*) FILTER (
      WHERE status IN ('pending', 'failed')
        AND attempts >= $2
    )::int AS exhausted,
    min(created_at) FILTER (
      WHERE status IN ('pending', 'failed')
    ) AS oldest_pending_at,
    min(next_attempt_at) FILTER (
      WHERE status IN ('pending', 'failed')
    ) AS next_due_at,
    coalesce(max(attempts) FILTER (
      WHERE status IN ('pending', 'failed')
    ), 0)::int AS max_attempts
  FROM outbox_events
`;

// Состояние очереди для health/метрик (US-23/T-04): сколько событий каждого
// статуса, сколько готово к попытке, возраст старейшего неотправленного и
// максимум попыток. Данных клиента здесь нет.
export async function getOutboxQueueStats(
  pool,
  { now = new Date(), maxAttempts = DEFAULT_MAX_ATTEMPTS } = {},
) {
  if (!pool || typeof pool.query !== 'function') {
    throw new TypeError('getOutboxQueueStats: нужен пул или клиент PostgreSQL.');
  }
  requireDate(now, 'getOutboxQueueStats: now');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new TypeError('getOutboxQueueStats: maxAttempts должен быть целым числом >= 1.');
  }

  const { rows } = await query(pool, QUEUE_STATS_SQL, [
    now.toISOString(),
    maxAttempts,
  ]);
  const row = rows[0];
  const oldest = row.oldest_pending_at ? new Date(row.oldest_pending_at) : null;
  return {
    total: row.pending + row.failed + row.sent + row.dead,
    pending: row.pending,
    failed: row.failed,
    sent: row.sent,
    dead: row.dead,
    due: row.due,
    exhausted: row.exhausted,
    oldestPendingAt: timestamp(row.oldest_pending_at),
    oldestPendingAgeSec:
      oldest === null ? 0 : Math.max(0, Math.floor((now.getTime() - oldest.getTime()) / 1000)),
    nextDueAt: timestamp(row.next_due_at),
    maxAttempts: row.max_attempts,
  };
}

const DEFAULT_PRUNE_LIMIT = 1000;
const MAX_PRUNE_LIMIT = 10_000;

// Retention outbox: удаляет только отправленные события, доставленные раньше
// явной границы. Возраст считается по sent_at: событие, долго пролежавшее в
// dead-letter и отправленное сегодня, не должно удаляться сразу. dryRun по
// умолчанию: необратимое удаление требует явного dryRun: false. Политику,
// срок и расписание задаёт US-24/T-02; здесь только механизм пачками, чтобы
// job мог повторять вызов без потери управления. Неотправленные
// (pending/failed/dead) не попадают в выборку никогда.
export async function pruneSentOutboxEvents(
  pool,
  { sentBefore, dryRun = true, limit = DEFAULT_PRUNE_LIMIT } = {},
) {
  if (!pool || typeof pool.query !== 'function') {
    throw new TypeError('pruneSentOutboxEvents: нужен пул или клиент PostgreSQL.');
  }
  if (
    !(sentBefore instanceof Date) ||
    !Number.isFinite(sentBefore.getTime())
  ) {
    throw new TypeError('pruneSentOutboxEvents: sentBefore должен быть Date.');
  }
  if (typeof dryRun !== 'boolean') {
    throw new TypeError('pruneSentOutboxEvents: dryRun должен быть boolean.');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PRUNE_LIMIT) {
    throw new TypeError(
      `pruneSentOutboxEvents: limit должен быть целым числом от 1 до ${MAX_PRUNE_LIMIT}.`,
    );
  }

  const cutoff = sentBefore.toISOString();
  if (dryRun) {
    const { rows } = await query(
      pool,
      `SELECT count(*)::int AS matched
         FROM (
           SELECT 1
             FROM outbox_events
            WHERE status = 'sent'
              AND sent_at < $1::timestamptz
            ORDER BY sent_at, id
            LIMIT $2
         ) AS batch`,
      [cutoff, limit],
    );
    return { dryRun: true, matched: rows[0].matched, deleted: 0 };
  }

  const { rows } = await query(
    pool,
    `WITH batch AS (
       SELECT id
         FROM outbox_events
        WHERE status = 'sent'
          AND sent_at < $1::timestamptz
        ORDER BY sent_at, id
        LIMIT $2
        FOR UPDATE SKIP LOCKED
     ),
     removed AS (
       DELETE FROM outbox_events AS event
        USING batch
        WHERE event.id = batch.id
       RETURNING event.id
     )
     SELECT (SELECT count(*) FROM batch)::int AS matched,
            (SELECT count(*) FROM removed)::int AS deleted`,
    [cutoff, limit],
  );
  return { dryRun: false, ...rows[0] };
}

// Ручной повтор dead-letter. Роль проверяется здесь, пока HTTP-слой US-13 не
// ввёл административную сессию (US-10). Повтор пишет аудит в той же
// транзакции, что и возврат события в очередь.
export async function retryDeadOutboxEvent(
  pool,
  id,
  { actor, role, now = new Date() } = {},
) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('retryDeadOutboxEvent: нужен пул PostgreSQL.');
  }
  if (typeof id !== 'string' || !UUID_RE.test(id)) {
    throw new OutboxServiceError('outbox_not_found', 'Событие не найдено.', { status: 404 });
  }
  if (typeof actor !== 'string' || actor.trim() === '') {
    throw new TypeError('retryDeadOutboxEvent: actor должен быть непустой строкой.');
  }
  if (!DEAD_LETTER_ROLES.has(role)) {
    throw new OutboxServiceError(
      'role_forbidden',
      'Повтор dead-letter доступен только администратору или владельцу.',
      { status: 403 },
    );
  }
  requireDate(now, 'retryDeadOutboxEvent: now');

  return withTransaction(pool, async (client) => {
    const existing = await lockOutboxEventById(client, id);
    if (!existing) {
      throw new OutboxServiceError('outbox_not_found', 'Событие не найдено.', { status: 404 });
    }
    if (existing.status !== 'dead') {
      throw new OutboxServiceError(
        'outbox_not_dead',
        'Повторить можно только событие из dead-letter.',
        { status: 409 },
      );
    }

    const updated = await requeueDeadOutboxEvent(client, id, { now });
    if (!updated) {
      throw new OutboxServiceError(
        'outbox_not_dead',
        'Событие уже изменено. Обновите очередь и повторите действие.',
        { status: 409 },
      );
    }

    await appendAudit(client, {
      actor,
      source: 'admin_ui',
      channel: 'admin_ui',
      action: 'outbox.dead_retry',
      entityType: 'outbox_event',
      entityId: id,
      before: {
        id: existing.id,
        type: existing.type,
        status: existing.status,
        attempts: existing.attempts,
        lastError: existing.lastError,
      },
      after: {
        id: updated.id,
        type: updated.type,
        status: updated.status,
        attempts: updated.attempts,
        nextAttemptAt: updated.nextAttemptAt,
      },
      context: { result: 'requeued' },
    });

    return { event: updated, requeued: true };
  });
}
