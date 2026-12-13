// SQL-выборка занятости дня (US-03/T-02). Конфигурация — ресурс, услуги,
// часы, блокировки — читается теми же функциями db/rules.js, что и снимок
// getBookingRules: семантика дня и проекции не должны расходиться (TD-049).
// Занятость уменьшают только подтверждённые брони; pending слот не занимает.
import { normalizeDatabaseError } from './errors.js';
import {
  mapBookingBusy,
  mapCalendarBlockAvailability,
  mapResource,
  mapService,
  mapWorkingHoursWindow,
} from './mappers.js';
import { withTransaction } from './pool.js';
import {
  loadCalendarBlocksForRange,
  loadResource,
  loadServicesForResource,
  loadWorkingHours,
} from './rules.js';
import { localDayBounds, parseDateOnly } from '../domain/time.js';

// Выражение tstzrange и предикат status обязаны совпадать с EXCLUDE-
// ограничением 0014_bookings.sql: его GiST-индекс — индекс этой выборки.
// Другое выражение или предикат не применятся и дадут seq scan.
export function buildDayBusyQuery({ resourceId, startsAt, endsAt }) {
  return {
    text: `SELECT starts_at, ends_at, occupied_starts_at, occupied_ends_at,
                  service_id, request_id, people
             FROM bookings
            WHERE resource_id = $1
              AND status = 'confirmed'
              AND tstzrange(occupied_starts_at, occupied_ends_at, '[)')
                  && tstzrange($2::timestamptz, $3::timestamptz, '[)')
            ORDER BY starts_at, id`,
    params: [resourceId, startsAt, endsAt],
  };
}

// Одна выборка занятости на день/ресурс независимо от числа броней.
// Колонки только для расчёта и админского разбора конфликта: адрес выезда
// (ПДн) и прочие поля брони не читаются.
export async function loadDayBusy(executor, { resourceId, startsAt, endsAt }) {
  const { text, params } = buildDayBusyQuery({ resourceId, startsAt, endsAt });
  try {
    const { rows } = await executor.query(text, params);
    return rows;
  } catch (error) {
    throw normalizeDatabaseError(error);
  }
}

// Контекст дня для расчёта доступности. REPEATABLE READ даёт всем частям
// одно состояние при конкурентной правке правил — как в getBookingRules.
// Границы дня — локальные (Europe/Saratov), запрос к timestamptz в UTC.
// Бронь, выходящая за полночь, возвращается целиком: молчаливая обрезка
// сломала бы проверку пересечений. resource: null — решение о 404 принимает
// сервис (US-03/T-03); он же валидирует UUID и дату до вызова.
export async function loadDayContext(resourceId, date, { pool } = {}) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('loadDayContext: нужен пул PostgreSQL.');
  }
  const day = parseDateOnly(date);
  const bounds = day ? localDayBounds(day.ymd) : null;
  if (!day || !bounds) {
    throw new TypeError('loadDayContext: date должен быть календарной датой YYYY-MM-DD.');
  }

  return withTransaction(pool, async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');

    const resourceRow = await loadResource(client, resourceId);
    if (!resourceRow) {
      return {
        resource: null,
        date: day.ymd,
        weekday: day.weekday,
        day: bounds,
        services: [],
        workingHours: [],
        blocks: [],
        busy: [],
      };
    }

    const serviceRows = await loadServicesForResource(client, resourceId);
    const hourRows = await loadWorkingHours(client, resourceId);
    const blockRows = await loadCalendarBlocksForRange(client, {
      resourceId,
      startsAt: bounds.startsAt,
      endsAt: bounds.endsAt,
    });
    const busyRows = await loadDayBusy(client, {
      resourceId,
      startsAt: bounds.startsAt,
      endsAt: bounds.endsAt,
    });

    return {
      resource: mapResource(resourceRow),
      date: day.ymd,
      weekday: day.weekday,
      day: bounds,
      services: serviceRows.map((row) => ({
        ...mapService(row),
        resourceIds: row.resource_ids,
      })),
      workingHours: hourRows.map(mapWorkingHoursWindow),
      blocks: blockRows.map(mapCalendarBlockAvailability),
      busy: busyRows.map(mapBookingBusy),
    };
  });
}