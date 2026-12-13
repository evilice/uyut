// Маппинг строк PostgreSQL в доменные объекты правил записи.
// Один источник имён полей: SQL-схема snake_case → camelCase домена.
// Функции чистые и не ходят в БД, поэтому проверяются unit-тестами.
import { isNoResponse, isPossibleDuplicate } from '../domain/request-search.js';
import { formatTimeOfDay, parseTimeOfDay } from '../domain/time.js';

function timestamp(value) {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : value;
}

export function mapResource(row) {
  return {
    id: row.id,
    name: row.name,
    active: row.active,
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

export function mapService(row) {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    kind: row.kind,
    durationMin: row.duration_min,
    capacityMin: row.capacity_min,
    capacityMax: row.capacity_max,
    bufferBeforeMin: row.buffer_before_min,
    bufferAfterMin: row.buffer_after_min,
    // numeric приходит строкой: сохраняем точное десятичное значение, чтобы
    // не превращать деньги в binary64. Агрегаты считаются в SQL.
    price: row.price,
    requiresAddress: row.requires_address,
    active: row.active,
    archivedAt: timestamp(row.archived_at),
    version: row.version,
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

export function mapWorkingHours(row) {
  return {
    id: row.id,
    resourceId: row.resource_id,
    dayOfWeek: row.day_of_week,
    opensAt: row.opens_at,
    closesAt: row.closes_at,
    active: row.active,
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

// Тип time PostgreSQL приходит как 'HH:MM:SS'; домен и API работают с 'HH:MM'.
export function clockFromDb(value) {
  const minutes = parseTimeOfDay(value);
  return minutes === null ? String(value) : formatTimeOfDay(minutes);
}

// Рабочие часы снимка доступности: время нормализовано к 'HH:MM'.
export function mapWorkingHoursWindow(row) {
  return {
    ...mapWorkingHours(row),
    opensAt: clockFromDb(row.opens_at),
    closesAt: clockFromDb(row.closes_at),
  };
}

export function mapCalendarBlock(row) {
  return {
    id: row.id,
    resourceId: row.resource_id,
    startsAt: timestamp(row.starts_at),
    endsAt: timestamp(row.ends_at),
    kind: row.kind,
    note: row.note,
    createdBy: row.created_by,
    createdAt: timestamp(row.created_at),
  };
}

// Для расчёта доступности заметка и автор блокировки не нужны: это свободный
// текст, который не должен попасть в публичный снимок US-03. Общая проекция
// getBookingRules и loadDayContext (TD-049): расходиться им нельзя.
export function mapCalendarBlockAvailability(row) {
  return {
    id: row.id,
    resourceId: row.resource_id,
    startsAt: timestamp(row.starts_at),
    endsAt: timestamp(row.ends_at),
    kind: row.kind,
  };
}

// Занятость дня (US-03/T-02): только интервалы, буферы и ссылки для админского
// разбора конфликта. Адрес выезда — ПДн, в выборку доступности не входит.
export function mapBookingBusy(row) {
  return {
    startsAt: timestamp(row.starts_at),
    endsAt: timestamp(row.ends_at),
    occupiedStartsAt: timestamp(row.occupied_starts_at),
    occupiedEndsAt: timestamp(row.occupied_ends_at),
    serviceId: row.service_id,
    requestId: row.request_id,
    people: row.people,
  };
}

export function mapSetting(row) {
  return {
    key: row.key,
    value: row.value,
    version: row.version,
    updatedBy: row.updated_by,
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

export function mapSettingVersion(row) {
  return {
    id: row.id,
    key: row.key,
    value: row.value,
    version: row.version,
    changedBy: row.changed_by,
    changedAt: timestamp(row.changed_at),
  };
}

// Заявка: числа-последовательности (number) и numeric (price_snapshot)
// остаются строками, чтобы не терять точность. Даты — ISO-строки.
export function mapRequest(row) {
  return {
    id: row.id,
    number: row.number,
    source: row.source,
    formType: row.form_type,
    status: row.status,
    clientName: row.client_name,
    contactType: row.contact_type,
    contactValue: row.contact_value,
    comment: row.comment,
    payload: row.payload,
    consentVersion: row.consent_version,
    serviceId: row.service_id,
    resourceId: row.resource_id,
    desiredStartAt: timestamp(row.desired_start_at),
    people: row.people,
    address: row.address,
    priceSnapshot: row.price_snapshot,
    firstResponseAt: timestamp(row.first_response_at),
    dedupeHint: row.dedupe_hint,
    assignedTo: row.assigned_to,
    assignedAt: timestamp(row.assigned_at),
    version: row.version,
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

// Элемент списка заявок (US-02/T-06). Сознательно без contact_value,
// comment, payload и address: полные контакты и текст — только в карточке
// (US-11/US-13). Признаки «без ответа» и «возможный дубль» вычисляются.
export function mapRequestListItem(row) {
  return {
    id: row.id,
    number: row.number,
    source: row.source,
    formType: row.form_type,
    status: row.status,
    clientName: row.client_name,
    contactType: row.contact_type,
    serviceId: row.service_id,
    resourceId: row.resource_id,
    desiredStartAt: timestamp(row.desired_start_at),
    people: row.people,
    firstResponseAt: timestamp(row.first_response_at),
    dedupeHint: row.dedupe_hint,
    assignedTo: row.assigned_to,
    version: row.version,
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
    noResponse: isNoResponse(row),
    possibleDuplicate: isPossibleDuplicate(row),
  };
}

// Событие outbox: payload остаётся как есть, даты — ISO-строками. После
// успешной отправки worker очищает payload, метаданные и dedupe_key остаются.
export function mapOutboxEvent(row) {
  return {
    id: row.id,
    type: row.type,
    version: row.version,
    payload: row.payload,
    status: row.status,
    attempts: row.attempts,
    // bigint приходит строкой; счётчик захватов не превышает безопасное
    // целое на практике, а worker'у нужен number для fencing-сравнений.
    claimSeq: row.claim_seq === null || row.claim_seq === undefined ? null : Number(row.claim_seq),
    nextAttemptAt: timestamp(row.next_attempt_at),
    lastError: row.last_error,
    dedupeKey: row.dedupe_key,
    occurredAt: timestamp(row.occurred_at),
    createdAt: timestamp(row.created_at),
    sentAt: timestamp(row.sent_at),
  };
}

export function mapAuditEvent(row) {
  return {
    id: row.id,
    actor: row.actor,
    source: row.source,
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    before: row.before,
    after: row.after,
    channel: row.channel,
    context: row.context,
    inputHash: row.input_hash,
    confirmedBy: row.confirmed_by,
    createdAt: timestamp(row.created_at),
  };
}
