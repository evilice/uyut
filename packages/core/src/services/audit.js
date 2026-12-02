// Метрики аудита для R1 (US-05/T-01).
//
// Полноценный экспорт метрик, ошибки записи и алерты появятся в US-23/T-04;
// здесь минимальный источник истины — сама append-only таблица. SQL-агрегат
// не требует отдельной инфраструктуры и не содержит ПДн.
import { query } from '../db/pool.js';

function normalizeBoundary(value, field) {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new TypeError(`getAuditStats: ${field} должен быть Date или ISO-датой.`);
  }
  return date.toISOString();
}

const STATS_SQL = `
  SELECT source, count(*)::int AS events
    FROM audit_events
   WHERE ($1::timestamptz IS NULL OR created_at >= $1::timestamptz)
     AND ($2::timestamptz IS NULL OR created_at < $2::timestamptz)
   GROUP BY source
   ORDER BY source
`;

// Количество событий, разбивка и доля источников. Период — полуинтервал
// [from, to), как и остальные интервалы проекта.
export async function getAuditStats(pool, { from = null, to = null } = {}) {
  if (!pool || typeof pool.query !== 'function') {
    throw new TypeError('getAuditStats: нужен пул или клиент PostgreSQL.');
  }
  const fromIso = normalizeBoundary(from, 'from');
  const toIso = normalizeBoundary(to, 'to');
  if (fromIso !== null && toIso !== null && fromIso >= toIso) {
    throw new TypeError('getAuditStats: from должен быть раньше to.');
  }

  const { rows } = await query(pool, STATS_SQL, [fromIso, toIso]);
  const total = rows.reduce((sum, row) => sum + row.events, 0);

  return {
    total,
    bySource: rows.map((row) => ({
      source: row.source,
      events: row.events,
      sharePercent: total === 0 ? 0 : Math.round((row.events / total) * 10_000) / 100,
    })),
    from: fromIso,
    to: toIso,
  };
}
