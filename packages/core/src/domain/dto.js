// Контракты доступности US-03/T-03: AvailabilityQuery, PublicAvailability,
// AdminAvailability. Чистые проекции расчёта: ни SQL, ни HTTP, ни системных
// часов. Публичная проекция — только free/busy и допустимые старты: без
// причин, людей, контактов, ID броней/заявок и остатка мест, чтобы по ответу
// нельзя было перебирать чужие брони. Админская добавляет причины, ссылки на
// конфликтующие брони/заявки и блокировки, доступность сверх вместимости.
//
// Альтернативы (US-03/T-04) приходят уже готовыми для своей аудитории и здесь
// только пробрасываются; до T-04 список пуст.

import { blockReason, occupiedRange, REASON } from './booking-rules.js';
import { interval, intervalsOverlap } from './intervals.js';
import { parseInstant } from './time.js';

export const AUDIENCE = Object.freeze({
  PUBLIC: 'public',
  ADMIN: 'admin',
});

export const SLOT_STATUS = Object.freeze({
  FREE: 'free',
  BUSY: 'busy',
});

/**
 * Нормализованный запрос доступности (валидация — в сервисе US-03/T-03).
 * @typedef {Object} AvailabilityQuery
 * @property {string} serviceId UUID услуги.
 * @property {string} date Календарный день YYYY-MM-DD в Europe/Saratov.
 * @property {number} people Положительное целое; по умолчанию 1.
 * @property {string|null} resourceId UUID ресурса; null — единственный ресурс услуги.
 */

/**
 * Публичный ответ: только занятость и допустимые старты.
 * @typedef {Object} PublicAvailability
 * @property {string} date
 * @property {string} serviceId
 * @property {{startsAt: string, status: 'free'|'busy'}[]} slots
 * @property {Array} alternatives Публичные альтернативы US-03/T-04, без ПДн и причин.
 */

/**
 * Админский ответ: причины и ссылки на конфликтующие брони/заявки и блокировки.
 * Ссылка на бронь — через requestId и интервал: среди подтверждённых броней
 * заявка уникальна (частичный уникальный индекс bookings), поэтому ссылка
 * однозначна; ID брони в проекции занятости US-03/T-02 нет.
 * @typedef {Object} AdminAvailability
 * @property {string} date
 * @property {string} serviceId
 * @property {string} resourceId
 * @property {number} people
 * @property {string[]} reasons Причины уровня дня: ['past'] для прошедшей даты, иначе [].
 * @property {{startsAt: string, available: boolean, overCapacity: boolean,
 *   reasons: string[], conflicts: Array}[]} slots
 * @property {Array} alternatives Админские альтернативы US-03/T-04.
 */

const CONFLICT_REASONS = new Set([
  REASON.OVERLAP,
  REASON.BUFFER,
  REASON.CLOSED,
  REASON.RESOURCE_BUSY,
]);

function toInterval(startsAt, endsAt) {
  return interval(parseInstant(startsAt), parseInstant(endsAt));
}

// Ссылки на конкретные брони и блокировки, давшие причины конфликта. Те же
// примитивы и тот же порядок проверок, что в evaluateStart (raw → overlap,
// occupied → buffer), поэтому второго набора правил нет. Для слотов без
// конфликтов (past, closed по часам, capacity, service_unavailable) — пусто;
// service_unavailable не позволяет считать occupiedRange при битых правилах.
function slotConflicts(candidate, service, { blocks, busy }) {
  if (!candidate.reasons.some((reason) => CONFLICT_REASONS.has(reason))) return [];

  const startMs = parseInstant(candidate.startsAt);
  const occupied = occupiedRange({
    startsAt: candidate.startsAt,
    durationMin: service.durationMin,
    bufferBeforeMin: service.bufferBeforeMin,
    bufferAfterMin: service.bufferAfterMin,
  });
  const occupiedInterval = toInterval(occupied.startsAt, occupied.endsAt);
  const rawInterval = interval(startMs, startMs + service.durationMin * 60_000);
  const conflicts = [];

  for (const item of Array.isArray(busy) ? busy : []) {
    const booked = toInterval(item.startsAt, item.endsAt);
    let reason = null;
    if (intervalsOverlap(rawInterval, booked)) {
      reason = REASON.OVERLAP;
    } else {
      const occupiedBooked = item.occupiedStartsAt && item.occupiedEndsAt
        ? toInterval(item.occupiedStartsAt, item.occupiedEndsAt)
        : booked;
      if (intervalsOverlap(occupiedInterval, occupiedBooked)) reason = REASON.BUFFER;
    }
    if (!reason) continue;
    conflicts.push({
      type: 'booking',
      reason,
      requestId: item.requestId,
      serviceId: item.serviceId,
      startsAt: item.startsAt,
      endsAt: item.endsAt,
    });
  }

  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!intervalsOverlap(occupiedInterval, toInterval(block.startsAt, block.endsAt))) continue;
    conflicts.push({
      type: 'block',
      reason: blockReason(block.kind),
      blockId: block.id,
      kind: block.kind,
      startsAt: block.startsAt,
      endsAt: block.endsAt,
    });
  }

  return conflicts;
}

export function toPublicAvailability({ query, candidates, alternatives = [] }) {
  return {
    date: query.date,
    serviceId: query.serviceId,
    slots: candidates.map((candidate) => ({
      startsAt: candidate.startsAt,
      // Вместимость — мягкий лимит домена, но клиенту слот сверх лимита
      // показываем занятым: остаток мест не раскрывается (README US-03).
      status: candidate.available && !candidate.overCapacity
        ? SLOT_STATUS.FREE
        : SLOT_STATUS.BUSY,
    })),
    alternatives,
  };
}

export function toAdminAvailability({
  query,
  context,
  service,
  candidates,
  dayReasons = [],
  alternatives = [],
}) {
  return {
    date: query.date,
    serviceId: query.serviceId,
    resourceId: query.resourceId,
    people: query.people,
    reasons: [...dayReasons],
    slots: candidates.map((candidate) => ({
      startsAt: candidate.startsAt,
      available: candidate.available,
      overCapacity: candidate.overCapacity,
      reasons: [...candidate.reasons],
      conflicts: slotConflicts(candidate, service, context),
    })),
    alternatives,
  };
}