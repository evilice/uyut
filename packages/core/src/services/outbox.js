// Минимальные метрики outbox для R1 (US-05/T-02).
//
// Источник истины — сама очередь: SQL-агрегат не требует отдельной
// инфраструктуры. Здесь видны созданные события по типам и распределение по
// статусам. Lag, attempts, dead-letter, возраст старейшего события и ошибки
// worker'а добавляет T-03/T-06, экспорт и алерты — US-23/T-04.
import { query } from '../db/pool.js';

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
