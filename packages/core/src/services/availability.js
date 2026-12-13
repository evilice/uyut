// Сервис доступности (US-03/T-03): один вызов для сайта, бота и
// мини-приложения. Читает снимок дня (US-03/T-02), считает старты
// (US-03/T-01) и проецирует их в публичный или админский DTO (domain/dto.js).
// Ничего не пишет и не кэширует; HTTP-маршруты появятся в US-10/US-18.
//
// Ошибки: 404 услуга/ресурс, 422 параметры — AvailabilityServiceError.
// Ошибки БД (DatabaseError) пробрасываются без изменений: адаптер переводит
// DB_UNAVAILABLE в 503, как в apps/api/errors.js.

import { getStartCandidates } from '../domain/availability.js';
import { REASON } from '../domain/booking-rules.js';
import { AUDIENCE, toAdminAvailability, toPublicAvailability } from '../domain/dto.js';
import { localDayBounds, parseDateOnly, parseInstant } from '../domain/time.js';
import { loadDayContext } from '../db/availability.js';
import { loadServiceById, loadServiceResourceIds } from '../db/rules.js';

export const AVAILABILITY_ERROR = Object.freeze({
  INVALID_ID: 'invalid_id',
  DATE_INVALID: 'date_invalid',
  PEOPLE_INVALID: 'people_invalid',
  AUDIENCE_INVALID: 'audience_invalid',
  RESOURCE_REQUIRED: 'resource_required',
  SERVICE_NOT_FOUND: 'service_not_found',
  RESOURCE_NOT_FOUND: 'resource_not_found',
});

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class AvailabilityServiceError extends Error {
  constructor(code, message, { status = 422, field = null } = {}) {
    super(message);
    this.name = 'AvailabilityServiceError';
    this.code = code;
    this.status = status;
    this.field = field;
  }
}

function invalid(code, field, message) {
  throw new AvailabilityServiceError(code, message, { status: 422, field });
}

function notFound(code, message) {
  throw new AvailabilityServiceError(code, message, { status: 404 });
}

function requireUuid(value, field) {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    invalid(AVAILABILITY_ERROR.INVALID_ID, field, 'Идентификатор должен быть UUID.');
  }
  return value;
}

// Чистая валидация запроса (AvailabilityQuery). Экспортируется для unit-тестов,
// как валидаторы services/rules.js. people по умолчанию 1 — как в домене.
export function normalizeAvailabilityQuery(query) {
  if (query === null || typeof query !== 'object' || Array.isArray(query)) {
    invalid(AVAILABILITY_ERROR.INVALID_ID, 'serviceId', 'Запрос доступности должен быть объектом.');
  }
  const { serviceId, date, people = 1, resourceId = null } = query;
  requireUuid(serviceId, 'serviceId');
  if (resourceId !== null) requireUuid(resourceId, 'resourceId');

  const day = parseDateOnly(date);
  if (!day || !localDayBounds(day.ymd)) {
    invalid(AVAILABILITY_ERROR.DATE_INVALID, 'date', 'Дата должна быть календарным днём YYYY-MM-DD.');
  }
  if (!Number.isInteger(people) || people < 1) {
    invalid(
      AVAILABILITY_ERROR.PEOPLE_INVALID,
      'people',
      'Количество людей должно быть положительным целым.',
    );
  }
  return { serviceId, date: day.ymd, people, resourceId };
}

function normalizeAudience(audience) {
  if (audience !== AUDIENCE.PUBLIC && audience !== AUDIENCE.ADMIN) {
    invalid(
      AVAILABILITY_ERROR.AUDIENCE_INVALID,
      'audience',
      'Аудитория должна быть public или admin.',
    );
  }
  return audience;
}

function requirePool(pool) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('getAvailability: нужен пул PostgreSQL.');
  }
}

// resourceId не передан — берём единственный ресурс услуги. Отдельное чтение
// до снимка дня: это маршрутизация, а не часть расчёта; связь услуги и ресурса
// всё равно перепроверяется в снимке loadDayContext (404, если связь исчезла).
// Выбор «любой свободный ресурс» не реализуется (README US-03): несколько
// ресурсов — явная ошибка параметров.
async function resolveServiceResource(pool, serviceId) {
  const row = await loadServiceById(pool, serviceId);
  if (!row) {
    notFound(AVAILABILITY_ERROR.SERVICE_NOT_FOUND, 'Услуга не найдена.');
  }
  const resourceIds = await loadServiceResourceIds(pool, serviceId);
  if (resourceIds.length > 1) {
    invalid(
      AVAILABILITY_ERROR.RESOURCE_REQUIRED,
      'resourceId',
      'Услуга связана с несколькими ресурсами — укажите resourceId.',
    );
  }
  return resourceIds[0];
}

export async function getAvailability(
  query,
  { pool, audience = AUDIENCE.PUBLIC, now = new Date() } = {},
) {
  const normalized = normalizeAvailabilityQuery(query);
  const targetAudience = normalizeAudience(audience);
  requirePool(pool);
  const nowMs = parseInstant(now);
  if (nowMs === null) {
    throw new TypeError('getAvailability: now должен быть Date или ISO-датой.');
  }

  const resourceId = normalized.resourceId
    ?? await resolveServiceResource(pool, normalized.serviceId);
  const context = await loadDayContext(resourceId, normalized.date, { pool });
  if (!context.resource) {
    notFound(AVAILABILITY_ERROR.RESOURCE_NOT_FOUND, 'Ресурс не найден.');
  }
  // Услуга ищется только среди связанных с ресурсом: чужая услуга не должна
  // подтверждать своё существование в этом ресурсе.
  const service = context.services.find((item) => item.id === normalized.serviceId);
  if (!service) {
    notFound(AVAILABILITY_ERROR.SERVICE_NOT_FOUND, 'Услуга не найдена.');
  }

  // Целиком прошедший день — пустая выдача с причиной past (админ); клиент
  // видит пустой список без причин. Частично прошедший день считается обычно:
  // прошедшие старты получают past поштучно.
  const dayEnd = parseInstant(context.day.endsAt);
  const pastDay = dayEnd !== null && dayEnd <= nowMs;
  const candidates = pastDay ? [] : getStartCandidates({
    date: context.date,
    service,
    resource: context.resource,
    workingHours: context.workingHours,
    blocks: context.blocks,
    busy: context.busy,
    people: normalized.people,
    now: nowMs,
  });
  const dayReasons = pastDay ? [REASON.PAST] : [];
  const fullQuery = { ...normalized, resourceId };

  return targetAudience === AUDIENCE.ADMIN
    ? toAdminAvailability({
      query: fullQuery,
      context,
      service,
      candidates,
      dayReasons,
    })
    : toPublicAvailability({ query: fullQuery, candidates });
}