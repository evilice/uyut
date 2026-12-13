// Правила записи US-01/T-03: сетка стартов, окно 11:00–18:00, буферы,
// вместимость, рабочие часы и блокировки. Чистый домен: ни SQL, ни HTTP,
// ни системных часов — `now` передаётся явно.
//
// `available` означает отсутствие жёсткого конфликта. `capacity` — мягкий
// лимит: он попадает в `reasons[]` и в `overCapacity`, но не скрывает слот от
// админского расчёта (US-04 решает, подтверждать ли сверх лимита).

import {
  formatTimeOfDay,
  localDateTimeParts,
  localDayBounds,
  parseInstant,
  parseTimeOfDay,
  zonedDateTimeToUtc,
  parseDateOnly,
} from './time.js';
import { interval, intervalsOverlap } from './intervals.js';

export const START_GRID_MINUTES = 30;
export const START_WINDOW_OPENS_AT = '11:00';
export const START_WINDOW_CLOSES_AT = '18:00';

const OPEN_MINUTES = parseTimeOfDay(START_WINDOW_OPENS_AT);
const CLOSE_MINUTES = parseTimeOfDay(START_WINDOW_CLOSES_AT);

export const REASON = Object.freeze({
  OUTSIDE_HOURS: 'outside_hours',
  CLOSED: 'closed',
  PAST: 'past',
  OVERLAP: 'overlap',
  BUFFER: 'buffer',
  CAPACITY: 'capacity',
  RESOURCE_BUSY: 'resource_busy',
  SERVICE_UNAVAILABLE: 'service_unavailable',
});

export const SERVICE_RULE_ERROR = Object.freeze({
  DURATION_INVALID: 'duration_invalid',
  BUFFERS_INVALID: 'buffers_invalid',
  CAPACITY_INVALID: 'capacity_invalid',
});

// День, в который ресурс закрыт целиком, а не занят на часть дня.
const CLOSED_BLOCK_KINDS = new Set(['day_off', 'vacation', 'sanitary']);

const isNonNegativeInt = (value) => Number.isInteger(value) && value >= 0;

export function serviceRuleErrors(service) {
  const value = service ?? {};
  const errors = [];
  if (!(Number.isInteger(value.durationMin) && value.durationMin > 0)) {
    errors.push(SERVICE_RULE_ERROR.DURATION_INVALID);
  }
  if (
    !isNonNegativeInt(value.bufferBeforeMin) ||
    !isNonNegativeInt(value.bufferAfterMin)
  ) {
    errors.push(SERVICE_RULE_ERROR.BUFFERS_INVALID);
  }
  if (
    !(Number.isInteger(value.capacityMin) && value.capacityMin >= 1) ||
    !(Number.isInteger(value.capacityMax) && value.capacityMax >= value.capacityMin) ||
    !(value.capacityMax > 0)
  ) {
    errors.push(SERVICE_RULE_ERROR.CAPACITY_INVALID);
  }
  return errors;
}

export function isServiceAvailable(service) {
  if (!service || service.active === false || Boolean(service.archivedAt)) return false;
  return serviceRuleErrors(service).length === 0;
}

// Старты по сетке 30 минут в окне 11:00–18:00 включительно. Рабочие часы
// сужают окно позже, в evaluateStart; расширить его они не могут.
export function startGrid(date) {
  const day = parseDateOnly(date);
  if (!day) return [];
  const starts = [];
  for (let minutes = OPEN_MINUTES; minutes <= CLOSE_MINUTES; minutes += START_GRID_MINUTES) {
    const startsAt = zonedDateTimeToUtc(`${day.ymd}T${formatTimeOfDay(minutes)}`);
    if (startsAt) starts.push(startsAt);
  }
  return starts;
}

export function occupiedRange({
  startsAt,
  durationMin,
  bufferBeforeMin = 0,
  bufferAfterMin = 0,
}) {
  // Поля намеренно нейтральные: для брони их можно передать в `busy` как
  // occupiedStartsAt/occupiedEndsAt, для кандидата — использовать напрямую.
  const startMs = parseInstant(startsAt);
  if (startMs === null) {
    throw new TypeError('occupiedRange: startsAt должен быть моментом');
  }
  if (!Number.isInteger(durationMin) || durationMin <= 0) {
    throw new RangeError('occupiedRange: durationMin должен быть положительным целым');
  }
  if (!isNonNegativeInt(bufferBeforeMin) || !isNonNegativeInt(bufferAfterMin)) {
    throw new RangeError('occupiedRange: буферы должны быть неотрицательными целыми');
  }
  const start = startMs - bufferBeforeMin * 60_000;
  const end = startMs + durationMin * 60_000 + bufferAfterMin * 60_000;
  return {
    startsAt: new Date(start).toISOString(),
    endsAt: new Date(end).toISOString(),
  };
}

function toInterval(startsAt, endsAt, label) {
  const start = parseInstant(startsAt);
  const end = parseInstant(endsAt);
  if (start === null || end === null) {
    throw new TypeError(`${label}: границы должны быть моментами`);
  }
  return interval(start, end);
}

// Пересечение рабочих часов дня с глобальным окном стартов. Пустой список —
// день закрыт. Границы включительные: closes_at — последний допустимый старт.
// Некорректное окно — ошибка конфигурации, а не молчаливое закрытие дня:
// иначе опечатка в настройках выглядит как законный выходной.
function effectiveWindows(workingHours, weekday) {
  const windows = [];
  for (const row of Array.isArray(workingHours) ? workingHours : []) {
    if (!row || row.active === false || +row.dayOfWeek !== weekday) continue;
    const opens = parseTimeOfDay(row.opensAt);
    const closes = parseTimeOfDay(row.closesAt);
    if (opens === null || closes === null || closes <= opens) {
      throw new TypeError('workingHours: некорректное рабочее окно');
    }
    const start = Math.max(opens, OPEN_MINUTES);
    const end = Math.min(closes, CLOSE_MINUTES);
    if (start <= end) windows.push({ start, end });
  }
  return windows;
}

// Экспортируется для проекции конфликтов админского DTO (US-03/T-03):
// причина блокировки должна определяться в одном месте.
export function blockReason(kind) {
  return CLOSED_BLOCK_KINDS.has(kind) ? REASON.CLOSED : REASON.RESOURCE_BUSY;
}

export function evaluateStart({
  start,
  service,
  workingHours = [],
  blocks = [],
  busy = [],
  people = 1,
  now,
} = {}) {
  if (now === undefined) {
    throw new TypeError('evaluateStart: now обязателен, системное время не читается');
  }
  const nowMs = parseInstant(now);
  if (nowMs === null) throw new TypeError('evaluateStart: now должен быть моментом');
  const startMs = parseInstant(start);
  if (startMs === null) throw new TypeError('evaluateStart: start должен быть моментом');
  const local = localDateTimeParts(startMs);
  if (!local) throw new TypeError('evaluateStart: не удалось разобрать локальное время');

  const startsAt = new Date(startMs).toISOString();
  if (!Number.isInteger(people) || people < 1) {
    throw new TypeError('evaluateStart: people должен быть положительным целым');
  }
  if (!isServiceAvailable(service)) {
    return {
      startsAt,
      available: false,
      reasons: [REASON.SERVICE_UNAVAILABLE],
      overCapacity: false,
    };
  }

  const durationMs = service.durationMin * 60_000;
  const occupied = interval(
    startMs - service.bufferBeforeMin * 60_000,
    startMs + durationMs + service.bufferAfterMin * 60_000,
  );
  const raw = interval(startMs, startMs + durationMs);
  const reasons = new Set();

  if (startMs < nowMs) reasons.add(REASON.PAST);

  const startMinutes = parseTimeOfDay(local.hm);
  const windows = effectiveWindows(workingHours, local.weekday);
  if (windows.length === 0) {
    reasons.add(REASON.CLOSED);
  } else if (
    startMinutes === null ||
    startMs % 60_000 !== 0 ||
    startMinutes % START_GRID_MINUTES !== 0 ||
    !windows.some((window) => startMinutes >= window.start && startMinutes <= window.end)
  ) {
    reasons.add(REASON.OUTSIDE_HOURS);
  }

  // Занятость с буферами должна целиком лежать в локальном дне:
  // [start − buffer_before, end + buffer_after). Ровно полночь — уже
  // следующий день, но полуинтервал [18:00, 00:00) её не включает.
  const day = localDayBounds(local.ymd);
  const dayStart = day ? parseInstant(day.startsAt) : null;
  const dayEnd = day ? parseInstant(day.endsAt) : null;
  if (
    dayStart === null ||
    dayEnd === null ||
    occupied.start < dayStart ||
    occupied.end > dayEnd
  ) {
    reasons.add(REASON.OUTSIDE_HOURS);
  }

  for (const block of Array.isArray(blocks) ? blocks : []) {
    const blocked = toInterval(block.startsAt, block.endsAt, 'block');
    if (intervalsOverlap(occupied, blocked)) reasons.add(blockReason(block.kind));
  }

  for (const item of Array.isArray(busy) ? busy : []) {
    const booked = toInterval(item.startsAt, item.endsAt, 'busy');
    if (intervalsOverlap(raw, booked)) {
      reasons.add(REASON.OVERLAP);
      continue;
    }
    const occupiedBooked = item.occupiedStartsAt && item.occupiedEndsAt
      ? toInterval(item.occupiedStartsAt, item.occupiedEndsAt, 'busy.occupied')
      : booked;
    if (intervalsOverlap(occupied, occupiedBooked)) reasons.add(REASON.BUFFER);
  }

  const overCapacity = Number.isInteger(people) && people > service.capacityMax;
  if (overCapacity) reasons.add(REASON.CAPACITY);

  const reasonList = [...reasons];
  return {
    startsAt,
    available: !reasonList.some((reason) => reason !== REASON.CAPACITY),
    reasons: reasonList,
    overCapacity,
  };
}
