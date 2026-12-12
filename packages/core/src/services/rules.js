// Сервис правил записи (US-01/T-05).
//
// Один вход для чтения и изменения услуг, рабочих часов, блокировок и
// настроек. HTTP-адаптер появится в US-10/US-13; здесь — доменные команды,
// проверка роли owner, оптимистическая версия, транзакция и аудит без ПДн.
//
// Снимок `getBookingRules` — вход для расчёта доступности US-03: услуги
// ресурса, недельные часы, блокировки выбранного дня и настройки. Расчёт
// доступности и занятость сюда не входят.
import { appendAudit, hashAuditInput } from '../db/audit.js';
import { withTransaction } from '../db/pool.js';
import {
  mapCalendarBlock,
  mapResource,
  mapService,
  mapSetting,
  mapWorkingHours,
} from '../db/mappers.js';
import {
  archiveServiceRow,
  countFutureServiceCommitments,
  deleteCalendarBlock,
  deleteWorkingHour,
  insertCalendarBlock,
  insertSetting,
  insertWorkingHour,
  loadCalendarBlocksForRange,
  loadResource,
  loadResourcesByIds,
  loadServiceResourceIds,
  loadServicesForResource,
  loadSettings,
  loadWorkingHours,
  lockCalendarBlockById,
  lockResource,
  lockServiceById,
  lockSetting,
  lockSettingKey,
  replaceServiceResources,
  updateServiceRow,
  updateSettingVersioned,
} from '../db/rules.js';
import { evaluateStart, isServiceAvailable, startGrid } from '../domain/booking-rules.js';
import {
  formatTimeOfDay,
  localDayBounds,
  parseDateOnly,
  parseInstant,
  parseTimeOfDay,
} from '../domain/time.js';

export const OWNER_ROLE = 'owner';

export const RULES_ERROR = Object.freeze({
  ROLE_FORBIDDEN: 'role_forbidden',
  VERSION_INVALID: 'version_invalid',
  VERSION_CONFLICT: 'version_conflict',
  CONFIRM_REQUIRED: 'confirm_required',
  INVALID_ID: 'invalid_id',
  DATE_INVALID: 'date_invalid',
  SERVICE_NOT_FOUND: 'service_not_found',
  RESOURCE_NOT_FOUND: 'resource_not_found',
  CALENDAR_BLOCK_NOT_FOUND: 'calendar_block_not_found',
  SERVICE_PATCH_INVALID: 'service_patch_invalid',
  SERVICE_FIELD_UNKNOWN: 'service_field_unknown',
  SERVICE_TITLE_INVALID: 'service_title_invalid',
  SERVICE_KIND_INVALID: 'service_kind_invalid',
  SERVICE_DURATION_INVALID: 'service_duration_invalid',
  SERVICE_CAPACITY_INVALID: 'service_capacity_invalid',
  SERVICE_BUFFERS_INVALID: 'service_buffers_invalid',
  SERVICE_PRICE_INVALID: 'service_price_invalid',
  SERVICE_ADDRESS_INVALID: 'service_address_invalid',
  SERVICE_RESOURCE_REQUIRED: 'service_resource_required',
  SERVICE_RESOURCE_INVALID: 'service_resource_invalid',
  SERVICE_RESOURCE_NOT_FOUND: 'service_resource_not_found',
  WORKING_HOURS_INVALID: 'working_hours_invalid',
  WORKING_HOURS_OVERLAP: 'working_hours_overlap',
  CALENDAR_BLOCK_INVALID: 'calendar_block_invalid',
  CALENDAR_BLOCK_KIND_INVALID: 'calendar_block_kind_invalid',
  CALENDAR_BLOCK_INTERVAL_INVALID: 'calendar_block_interval_invalid',
  CALENDAR_BLOCK_NOTE_INVALID: 'calendar_block_note_invalid',
  SETTING_KEY_INVALID: 'setting_key_invalid',
  SETTING_VALUE_INVALID: 'setting_value_invalid',
});

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const SETTING_KEY_RE = /^[a-z][a-z0-9_.-]{0,99}$/;
const PRICE_RE = /^\d{1,10}(?:\.\d{1,2})?$/;
const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)(?::00(?:\.0+)?)?$/;
const SERVICE_KINDS = new Set(['workshop', 'event', 'offsite']);
const CALENDAR_BLOCK_KINDS = new Set([
  'day_off',
  'vacation',
  'repair',
  'sanitary',
  'personal',
]);
const SERVICE_PATCH_FIELDS = new Set([
  'title',
  'kind',
  'durationMin',
  'capacityMin',
  'capacityMax',
  'bufferBeforeMin',
  'bufferAfterMin',
  'price',
  'requiresAddress',
  'resourceIds',
]);
const WORKING_HOURS_FIELDS = new Set(['dayOfWeek', 'opensAt', 'closesAt']);
const CALENDAR_BLOCK_FIELDS = new Set(['startsAt', 'endsAt', 'kind', 'note']);
const MAX_NOTE_LENGTH = 500;
// Верхние границы не дают уйти в integer PostgreSQL (PG_22003) и держат
// длительность/буферы в пределах суток: это конфигурация, а не таймаут.
const MAX_DURATION_MIN = 24 * 60;
const MAX_BUFFER_MIN = 24 * 60;
const MAX_CAPACITY = 1000;

export class RulesServiceError extends Error {
  constructor(code, message, { status = 422, field = null } = {}) {
    super(message);
    this.name = 'RulesServiceError';
    this.code = code;
    this.status = status;
    this.field = field;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function invalid(code, field, message) {
  throw new RulesServiceError(code, message, { status: 422, field });
}

function notFound(code, message) {
  throw new RulesServiceError(code, message, { status: 404 });
}

function versionConflict() {
  throw new RulesServiceError(
    RULES_ERROR.VERSION_CONFLICT,
    'Правила уже изменены. Обновите данные и повторите действие.',
    { status: 409, field: 'expectedVersion' },
  );
}

function requireOwner(role) {
  if (role !== OWNER_ROLE) {
    throw new RulesServiceError(
      RULES_ERROR.ROLE_FORBIDDEN,
      'Изменять правила записи может только владелец.',
      { status: 403 },
    );
  }
}

function requireActor(actor, operation) {
  if (typeof actor !== 'string' || !ACTOR_RE.test(actor)) {
    throw new TypeError(
      `${operation}: actor должен быть идентификатором без имени и контактов.`,
    );
  }
}

function requireTransactionalPool(pool, operation) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError(`${operation}: нужен пул PostgreSQL.`);
  }
}

function requireExpectedVersion(value) {
  if (!Number.isInteger(value) || value < 1) {
    invalid(
      RULES_ERROR.VERSION_INVALID,
      'expectedVersion',
      'Версия должна быть целым числом >= 1.',
    );
  }
}

function requireUuid(value, field) {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    invalid(RULES_ERROR.INVALID_ID, field, 'Идентификатор должен быть UUID.');
  }
  return value;
}

function normalizeNow(now, operation) {
  const ms = parseInstant(now);
  if (ms === null) {
    throw new TypeError(`${operation}: now должен быть Date или ISO-датой.`);
  }
  return new Date(ms).toISOString();
}

function normalizeClock(value, field) {
  if (typeof value !== 'string') {
    invalid(RULES_ERROR.WORKING_HOURS_INVALID, field, 'Время должно быть в формате HH:MM.');
  }
  const match = CLOCK_RE.exec(value);
  if (!match) {
    invalid(RULES_ERROR.WORKING_HOURS_INVALID, field, 'Время должно быть в формате HH:MM.');
  }
  return `${match[1]}:${match[2]}`;
}

function clockFromDb(value) {
  const minutes = parseTimeOfDay(value);
  return minutes === null ? String(value) : formatTimeOfDay(minutes);
}

function normalizePrice(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      invalid(RULES_ERROR.SERVICE_PRICE_INVALID, 'price', 'Цена должна быть неотрицательным числом.');
    }
    const text = value.toFixed(2);
    if (!PRICE_RE.test(text)) {
      invalid(RULES_ERROR.SERVICE_PRICE_INVALID, 'price', 'Цена выходит за допустимый диапазон.');
    }
    return text;
  }
  if (typeof value === 'string' && PRICE_RE.test(value)) {
    return Number(value).toFixed(2);
  }
  invalid(RULES_ERROR.SERVICE_PRICE_INVALID, 'price', 'Цена должна быть неотрицательным числом.');
}

function normalizeResourceIds(value) {
  if (!Array.isArray(value)) {
    invalid(
      RULES_ERROR.SERVICE_RESOURCE_INVALID,
      'resourceIds',
      'Список ресурсов должен быть массивом UUID.',
    );
  }
  if (value.length === 0) {
    invalid(
      RULES_ERROR.SERVICE_RESOURCE_REQUIRED,
      'resourceIds',
      'Услуга обязана быть связана хотя бы с одним ресурсом.',
    );
  }
  const ids = [];
  for (const id of value) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) {
      invalid(
        RULES_ERROR.SERVICE_RESOURCE_INVALID,
        'resourceIds',
        'Список ресурсов должен состоять из UUID.',
      );
    }
    const normalizedId = id.toLowerCase();
    if (ids.includes(normalizedId)) {
      invalid(
        RULES_ERROR.SERVICE_RESOURCE_INVALID,
        'resourceIds',
        'Ресурсы не должны повторяться.',
      );
    }
    ids.push(normalizedId);
  }
  return ids.sort();
}

function sameIds(left, right) {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

// Чистая валидация слияния патча с текущей услугой. Возвращает значения для
// UPDATE и итоговый список ресурсов; сравнение с текущими полями нужно, чтобы
// повтор того же изменения не поднимал версию и не писал аудит.
export function validateServiceUpdate(current, patch, currentResourceIds = []) {
  if (!isPlainObject(patch)) {
    invalid(
      RULES_ERROR.SERVICE_PATCH_INVALID,
      null,
      'Изменение услуги должно быть объектом.',
    );
  }
  for (const key of Object.keys(patch)) {
    if (!SERVICE_PATCH_FIELDS.has(key)) {
      invalid(
        RULES_ERROR.SERVICE_FIELD_UNKNOWN,
        key,
        `Поле «${key}» нельзя изменить через сервис правил.`,
      );
    }
  }

  const updates = {
    id: current.id,
    title: patch.title === undefined ? current.title : patch.title,
    kind: patch.kind === undefined ? current.kind : patch.kind,
    durationMin: patch.durationMin === undefined ? current.durationMin : patch.durationMin,
    capacityMin: patch.capacityMin === undefined ? current.capacityMin : patch.capacityMin,
    capacityMax: patch.capacityMax === undefined ? current.capacityMax : patch.capacityMax,
    bufferBeforeMin:
      patch.bufferBeforeMin === undefined ? current.bufferBeforeMin : patch.bufferBeforeMin,
    bufferAfterMin:
      patch.bufferAfterMin === undefined ? current.bufferAfterMin : patch.bufferAfterMin,
    price: patch.price === undefined ? normalizePrice(current.price) : normalizePrice(patch.price),
    requiresAddress:
      patch.requiresAddress === undefined ? current.requiresAddress : patch.requiresAddress,
  };

  if (typeof updates.title !== 'string' || updates.title.trim() === '') {
    invalid(
      RULES_ERROR.SERVICE_TITLE_INVALID,
      'title',
      'Название услуги не должно быть пустым.',
    );
  }
  updates.title = updates.title.trim();

  if (!SERVICE_KINDS.has(updates.kind)) {
    invalid(
      RULES_ERROR.SERVICE_KIND_INVALID,
      'kind',
      `Вид услуги должен быть одним из: ${[...SERVICE_KINDS].join(', ')}.`,
    );
  }

  if (
    !Number.isInteger(updates.durationMin) ||
    updates.durationMin <= 0 ||
    updates.durationMin > MAX_DURATION_MIN
  ) {
    invalid(
      RULES_ERROR.SERVICE_DURATION_INVALID,
      'durationMin',
      `Длительность должна быть целым числом от 1 до ${MAX_DURATION_MIN} минут.`,
    );
  }
  if (
    !Number.isInteger(updates.capacityMin) ||
    updates.capacityMin < 1 ||
    updates.capacityMin > MAX_CAPACITY
  ) {
    invalid(
      RULES_ERROR.SERVICE_CAPACITY_INVALID,
      'capacityMin',
      `capacity_min должен быть целым от 1 до ${MAX_CAPACITY}.`,
    );
  }
  if (
    !Number.isInteger(updates.capacityMax) ||
    updates.capacityMax < updates.capacityMin ||
    updates.capacityMax > MAX_CAPACITY
  ) {
    invalid(
      RULES_ERROR.SERVICE_CAPACITY_INVALID,
      'capacityMax',
      `capacity_max должен быть целым от capacity_min до ${MAX_CAPACITY}.`,
    );
  }
  if (
    !Number.isInteger(updates.bufferBeforeMin) ||
    updates.bufferBeforeMin < 0 ||
    updates.bufferBeforeMin > MAX_BUFFER_MIN
  ) {
    invalid(
      RULES_ERROR.SERVICE_BUFFERS_INVALID,
      'bufferBeforeMin',
      `buffer_before_min должен быть целым от 0 до ${MAX_BUFFER_MIN} минут.`,
    );
  }
  if (
    !Number.isInteger(updates.bufferAfterMin) ||
    updates.bufferAfterMin < 0 ||
    updates.bufferAfterMin > MAX_BUFFER_MIN
  ) {
    invalid(
      RULES_ERROR.SERVICE_BUFFERS_INVALID,
      'bufferAfterMin',
      `buffer_after_min должен быть целым от 0 до ${MAX_BUFFER_MIN} минут.`,
    );
  }
  if (typeof updates.requiresAddress !== 'boolean') {
    invalid(
      RULES_ERROR.SERVICE_ADDRESS_INVALID,
      'requiresAddress',
      'requiresAddress должен быть boolean.',
    );
  }

  const resourceIdsProvided = patch.resourceIds !== undefined;
  const resourceIds = resourceIdsProvided
    ? normalizeResourceIds(patch.resourceIds)
    : [...currentResourceIds].sort();
  const resourcesChanged = resourceIdsProvided && !sameIds(resourceIds, [...currentResourceIds].sort());

  const currentPrice = normalizePrice(current.price);
  const changed =
    updates.title !== current.title ||
    updates.kind !== current.kind ||
    updates.durationMin !== current.durationMin ||
    updates.capacityMin !== current.capacityMin ||
    updates.capacityMax !== current.capacityMax ||
    updates.bufferBeforeMin !== current.bufferBeforeMin ||
    updates.bufferAfterMin !== current.bufferAfterMin ||
    updates.price !== currentPrice ||
    updates.requiresAddress !== current.requiresAddress ||
    resourcesChanged;

  return { updates, resourceIds, resourcesChanged, changed };
}

// Замена недельного расписания. Окна одного дня не пересекаются, но могут
// примыкать друг к другу: [11:00, 18:00) и [18:00, 19:00) допустимы.
export function validateWorkingHours(windows) {
  if (!Array.isArray(windows)) {
    invalid(
      RULES_ERROR.WORKING_HOURS_INVALID,
      'windows',
      'Рабочие часы должны быть массивом окон.',
    );
  }

  const normalized = windows.map((window, index) => {
    const field = `windows[${index}]`;
    if (!isPlainObject(window)) {
      invalid(RULES_ERROR.WORKING_HOURS_INVALID, field, 'Окно должно быть объектом.');
    }
    for (const key of Object.keys(window)) {
      if (!WORKING_HOURS_FIELDS.has(key)) {
        invalid(
          RULES_ERROR.WORKING_HOURS_INVALID,
          `${field}.${key}`,
          `Поле «${key}» нельзя задать в рабочем окне.`,
        );
      }
    }
    if (
      !Number.isInteger(window.dayOfWeek) ||
      window.dayOfWeek < 1 ||
      window.dayOfWeek > 7
    ) {
      invalid(
        RULES_ERROR.WORKING_HOURS_INVALID,
        `${field}.dayOfWeek`,
        'День недели должен быть целым от 1 (понедельник) до 7 (воскресенье).',
      );
    }
    const opensAt = normalizeClock(window.opensAt, `${field}.opensAt`);
    const closesAt = normalizeClock(window.closesAt, `${field}.closesAt`);
    if (parseTimeOfDay(closesAt) <= parseTimeOfDay(opensAt)) {
      invalid(
        RULES_ERROR.WORKING_HOURS_INVALID,
        `${field}.closesAt`,
        'Конец окна должен быть позже начала.',
      );
    }
    return { dayOfWeek: window.dayOfWeek, opensAt, closesAt };
  });

  // Индекс для ошибки должен указывать на исходный элемент формы, а не на
  // позицию после сортировки.
  const ordered = normalized
    .map((window, index) => ({ window, index }))
    .sort(
      (left, right) =>
        left.window.dayOfWeek - right.window.dayOfWeek ||
        parseTimeOfDay(left.window.opensAt) - parseTimeOfDay(right.window.opensAt),
    );

  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1].window;
    const current = ordered[index];
    if (
      previous.dayOfWeek === current.window.dayOfWeek &&
      parseTimeOfDay(current.window.opensAt) < parseTimeOfDay(previous.closesAt)
    ) {
      invalid(
        RULES_ERROR.WORKING_HOURS_OVERLAP,
        `windows[${current.index}].opensAt`,
        'Рабочие окна одного дня не должны пересекаться.',
      );
    }
  }

  normalized.sort(
    (left, right) =>
      left.dayOfWeek - right.dayOfWeek ||
      parseTimeOfDay(left.opensAt) - parseTimeOfDay(right.opensAt),
  );

  return normalized;
}

export function validateCalendarBlock(block) {
  if (!isPlainObject(block)) {
    invalid(RULES_ERROR.CALENDAR_BLOCK_INVALID, null, 'Блокировка должна быть объектом.');
  }
  for (const key of Object.keys(block)) {
    if (!CALENDAR_BLOCK_FIELDS.has(key)) {
      invalid(
        RULES_ERROR.CALENDAR_BLOCK_INVALID,
        key,
        `Поле «${key}» нельзя задать в блокировке.`,
      );
    }
  }
  if (!CALENDAR_BLOCK_KINDS.has(block.kind)) {
    invalid(
      RULES_ERROR.CALENDAR_BLOCK_KIND_INVALID,
      'kind',
      `Вид блокировки должен быть одним из: ${[...CALENDAR_BLOCK_KINDS].join(', ')}.`,
    );
  }
  const startMs = parseInstant(block.startsAt);
  const endMs = parseInstant(block.endsAt);
  if (startMs === null || endMs === null || endMs <= startMs) {
    invalid(
      RULES_ERROR.CALENDAR_BLOCK_INTERVAL_INVALID,
      'startsAt',
      'Начало и конец блокировки должны быть моментами, конец — позже начала.',
    );
  }

  let note = block.note ?? null;
  if (note !== null && typeof note !== 'string') {
    invalid(
      RULES_ERROR.CALENDAR_BLOCK_NOTE_INVALID,
      'note',
      'Заметка блокировки должна быть строкой или null.',
    );
  }
  if (typeof note === 'string') {
    note = note.trim();
    if (note === '') note = null;
    else if (note.length > MAX_NOTE_LENGTH) {
      invalid(
        RULES_ERROR.CALENDAR_BLOCK_NOTE_INVALID,
        'note',
        `Заметка блокировки не должна быть длиннее ${MAX_NOTE_LENGTH} символов.`,
      );
    }
  }

  return {
    startsAt: new Date(startMs).toISOString(),
    endsAt: new Date(endMs).toISOString(),
    kind: block.kind,
    note,
  };
}

export function validateSettingKey(key) {
  if (typeof key !== 'string' || !SETTING_KEY_RE.test(key)) {
    invalid(
      RULES_ERROR.SETTING_KEY_INVALID,
      'key',
      'Ключ настройки: строчная латиница, цифры, точка, дефис и подчёркивание, первый символ — буква.',
    );
  }
  return key;
}

function assertJsonValue(value, field, depth) {
  if (depth > 20) {
    invalid(RULES_ERROR.SETTING_VALUE_INVALID, field, 'Значение настройки вложено слишком глубоко.');
  }
  if (value === null) return;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return;
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      invalid(RULES_ERROR.SETTING_VALUE_INVALID, field, 'Значение настройки не может содержать NaN или Infinity.');
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertJsonValue(item, `${field}[${index}]`, depth + 1));
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      assertJsonValue(item, `${field}.${key}`, depth + 1);
    }
    return;
  }
  invalid(
    RULES_ERROR.SETTING_VALUE_INVALID,
    field,
    'Значение настройки должно быть JSON-значением.',
  );
}

export function validateSettingValue(value) {
  assertJsonValue(value, 'value', 0);
  return value;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function serviceAuditSnapshot(service, resourceIds) {
  return {
    id: service.id,
    slug: service.slug,
    title: service.title,
    kind: service.kind,
    durationMin: service.durationMin,
    capacityMin: service.capacityMin,
    capacityMax: service.capacityMax,
    bufferBeforeMin: service.bufferBeforeMin,
    bufferAfterMin: service.bufferAfterMin,
    price: service.price,
    requiresAddress: service.requiresAddress,
    active: service.active,
    archivedAt: service.archivedAt,
    version: service.version,
    resourceIds: [...resourceIds].sort(),
  };
}

function workingHoursAuditSnapshot(row) {
  return {
    id: row.id,
    resourceId: row.resource_id,
    dayOfWeek: row.day_of_week,
    opensAt: clockFromDb(row.opens_at),
    closesAt: clockFromDb(row.closes_at),
    active: row.active,
  };
}

function calendarBlockAuditSnapshot(row) {
  const block = mapCalendarBlock(row);
  return {
    id: block.id,
    resourceId: block.resourceId,
    startsAt: block.startsAt,
    endsAt: block.endsAt,
    kind: block.kind,
  };
}

// Значение настройки может содержать произвольный JSON, поэтому в append-only
// аудит идёт хеш, а не сам объект: факт изменения есть, ПДн и свободного
// текста нет.
function settingAuditSnapshot(row) {
  const setting = mapSetting(row);
  return {
    key: setting.key,
    valueHash: hashAuditInput(setting.value),
    version: setting.version,
  };
}

function workingHoursDto(row) {
  return {
    ...mapWorkingHours(row),
    opensAt: clockFromDb(row.opens_at),
    closesAt: clockFromDb(row.closes_at),
  };
}

// Для расчёта доступности заметка и автор блокировки не нужны: это свободный
// текст, который не должен попасть в публичный снимок US-03.
function calendarBlockAvailabilityDto(row) {
  const block = mapCalendarBlock(row);
  return {
    id: block.id,
    resourceId: block.resourceId,
    startsAt: block.startsAt,
    endsAt: block.endsAt,
    kind: block.kind,
  };
}

// Снимок правил для US-03: что можно бронировать, когда и на сколько.
// Занятость (bookings) сюда не входит — её читает отдельный запрос доступности.
// REPEATABLE READ даёт всем частям снимка одно состояние при конкурентной
// правке правил.
export async function getBookingRules(resourceId, date, { pool } = {}) {
  requireTransactionalPool(pool, 'getBookingRules');
  requireUuid(resourceId, 'resourceId');

  const day = parseDateOnly(date);
  const bounds = day ? localDayBounds(day.ymd) : null;
  if (!day || !bounds) {
    invalid(RULES_ERROR.DATE_INVALID, 'date', 'Дата должна быть календарным днём YYYY-MM-DD.');
  }

  return withTransaction(pool, async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');

    const resource = await loadResource(client, resourceId);
    if (!resource) {
      notFound(RULES_ERROR.RESOURCE_NOT_FOUND, 'Ресурс не найден.');
    }

    const serviceRows = await loadServicesForResource(client, resourceId);
    const hourRows = await loadWorkingHours(client, resourceId);
    const blockRows = await loadCalendarBlocksForRange(client, {
      resourceId,
      startsAt: bounds.startsAt,
      endsAt: bounds.endsAt,
    });
    const settingRows = await loadSettings(client);

    return {
      resource: mapResource(resource),
      date: day.ymd,
      weekday: day.weekday,
      day: bounds,
      services: serviceRows.map((row) => ({
        ...mapService(row),
        resourceIds: row.resource_ids,
      })),
      workingHours: hourRows.map(workingHoursDto),
      blocks: blockRows.map(calendarBlockAvailabilityDto),
      settings: settingRows.map(mapSetting),
    };
  });
}

// Диагностика «услуга без доступных стартов» поверх правил, без занятости.
// Активные услуги с некорректными правилами или без единого допустимого
// старта в выбранный день попадают в отчёт с машинными причинами.
export function diagnoseBookingRules(snapshot, { now } = {}) {
  if (!snapshot || !Array.isArray(snapshot.services)) {
    throw new TypeError('diagnoseBookingRules: нужен снимок getBookingRules.');
  }
  if (!parseDateOnly(snapshot.date)) {
    throw new TypeError('diagnoseBookingRules: snapshot.date должен быть календарным днём.');
  }
  const nowMs = parseInstant(now);
  if (nowMs === null) {
    throw new TypeError('diagnoseBookingRules: now обязателен и должен быть моментом.');
  }

  const starts = startGrid(snapshot.date);
  const activeServices = snapshot.services.filter(
    (service) => service.active !== false && !service.archivedAt,
  );
  const servicesWithoutStarts = [];

  for (const service of activeServices) {
    if (!isServiceAvailable(service)) {
      servicesWithoutStarts.push({
        serviceId: service.id,
        slug: service.slug,
        reasons: ['service_unavailable'],
      });
      continue;
    }

    const reasons = new Set();
    let available = false;
    for (const start of starts) {
      const result = evaluateStart({
        start,
        service,
        workingHours: snapshot.workingHours,
        blocks: snapshot.blocks,
        busy: [],
        people: 1,
        now: nowMs,
      });
      if (result.available) {
        available = true;
        break;
      }
      result.reasons.forEach((reason) => reasons.add(reason));
    }

    if (!available) {
      servicesWithoutStarts.push({
        serviceId: service.id,
        slug: service.slug,
        reasons: [...reasons],
      });
    }
  }

  return {
    date: snapshot.date,
    weekday: snapshot.weekday,
    services: activeServices.length,
    servicesWithoutStarts,
  };
}

export async function getServiceStartDiagnostics(
  resourceId,
  date,
  { pool, now = new Date() } = {},
) {
  const snapshot = await getBookingRules(resourceId, date, { pool });
  return diagnoseBookingRules(snapshot, { now });
}

// Изменение правил услуги. Версия проверяется после FOR UPDATE, поэтому два
// владельца не проходят проверку одновременно; повтор без реальных изменений
// не поднимает версию и не пишет аудит.
export async function updateService(
  id,
  patch,
  { pool, actor, role, expectedVersion } = {},
) {
  requireOwner(role);
  requireActor(actor, 'updateService');
  requireTransactionalPool(pool, 'updateService');
  requireExpectedVersion(expectedVersion);
  requireUuid(id, 'id');

  return withTransaction(pool, async (client) => {
    const row = await lockServiceById(client, id);
    if (!row) notFound(RULES_ERROR.SERVICE_NOT_FOUND, 'Услуга не найдена.');
    if (row.version !== expectedVersion) versionConflict();

    const resourceIds = await loadServiceResourceIds(client, id);
    const current = mapService(row);
    const validation = validateServiceUpdate(current, patch, resourceIds);

    if (!validation.changed) {
      return { service: { ...current, resourceIds }, changed: false };
    }

    if (validation.resourcesChanged) {
      const resources = await loadResourcesByIds(client, validation.resourceIds);
      if (resources.length !== validation.resourceIds.length) {
        invalid(
          RULES_ERROR.SERVICE_RESOURCE_NOT_FOUND,
          'resourceIds',
          'Один или несколько ресурсов не найдены.',
        );
      }
    }

    const updated = await updateServiceRow(client, validation.updates);
    if (!updated) notFound(RULES_ERROR.SERVICE_NOT_FOUND, 'Услуга не найдена.');
    if (validation.resourcesChanged) {
      await replaceServiceResources(client, id, validation.resourceIds);
    }

    await appendAudit(client, {
      actor,
      source: 'admin_ui',
      channel: 'admin_ui',
      action: 'service.update',
      entityType: 'service',
      entityId: id,
      before: serviceAuditSnapshot(current, resourceIds),
      after: serviceAuditSnapshot(mapService(updated), validation.resourceIds),
    });

    return {
      service: { ...mapService(updated), resourceIds: validation.resourceIds },
      changed: true,
    };
  });
}

// Архивация — мягкое отключение: услуга исчезает из новых расчётов, но
// существующие заявки и будущие брони не трогаются. Опасное действие требует
// явного confirm; количество будущих ангажементов возвращается вызывающему.
export async function archiveService(
  id,
  { pool, actor, role, expectedVersion, confirm = false, now = new Date() } = {},
) {
  requireOwner(role);
  requireActor(actor, 'archiveService');
  requireTransactionalPool(pool, 'archiveService');
  requireExpectedVersion(expectedVersion);
  if (confirm !== true) {
    invalid(
      RULES_ERROR.CONFIRM_REQUIRED,
      'confirm',
      'Архивация услуги требует явного подтверждения.',
    );
  }
  const archivedAt = normalizeNow(now, 'archiveService');
  requireUuid(id, 'id');

  return withTransaction(pool, async (client) => {
    const row = await lockServiceById(client, id);
    if (!row) notFound(RULES_ERROR.SERVICE_NOT_FOUND, 'Услуга не найдена.');
    if (row.version !== expectedVersion) versionConflict();

    const resourceIds = await loadServiceResourceIds(client, id);
    const futureCommitments = await countFutureServiceCommitments(client, {
      serviceId: id,
      now: archivedAt,
    });
    if (!row.active) {
      return {
        service: { ...mapService(row), resourceIds },
        changed: false,
        futureCommitments,
      };
    }

    const updated = await archiveServiceRow(client, { id, now: archivedAt });
    if (!updated) notFound(RULES_ERROR.SERVICE_NOT_FOUND, 'Услуга не найдена.');

    await appendAudit(client, {
      actor,
      source: 'admin_ui',
      channel: 'admin_ui',
      action: 'service.archive',
      entityType: 'service',
      entityId: id,
      before: serviceAuditSnapshot(mapService(row), resourceIds),
      after: serviceAuditSnapshot(mapService(updated), resourceIds),
    });

    return {
      service: { ...mapService(updated), resourceIds },
      changed: true,
      futureCommitments,
    };
  });
}

// Замена недельного расписания ресурса. Неизменённые окна сохраняют id;
// изменённые удаляются и вставляются заново, каждое изменение — в аудит.
export async function setWorkingHours(resourceId, windows, { pool, actor, role } = {}) {
  requireOwner(role);
  requireActor(actor, 'setWorkingHours');
  requireTransactionalPool(pool, 'setWorkingHours');
  requireUuid(resourceId, 'resourceId');

  const normalized = validateWorkingHours(windows);

  return withTransaction(pool, async (client) => {
    const resource = await lockResource(client, resourceId);
    if (!resource) notFound(RULES_ERROR.RESOURCE_NOT_FOUND, 'Ресурс не найден.');

    const existing = await loadWorkingHours(client, resourceId);
    const matches = (row, window) =>
      row.active &&
      row.day_of_week === window.dayOfWeek &&
      clockFromDb(row.opens_at) === window.opensAt &&
      clockFromDb(row.closes_at) === window.closesAt;

    const removed = existing.filter(
      (row) => !normalized.some((window) => matches(row, window)),
    );
    const added = normalized.filter(
      (window) => !existing.some((row) => matches(row, window)),
    );

    for (const row of removed) {
      const deleted = await deleteWorkingHour(client, row.id);
      if (!deleted) continue;
      await appendAudit(client, {
        actor,
        source: 'admin_ui',
        channel: 'admin_ui',
        action: 'working_hours.remove',
        entityType: 'working_hours',
        entityId: deleted.id,
        before: workingHoursAuditSnapshot(deleted),
      });
    }

    for (const window of added) {
      const row = await insertWorkingHour(client, { resourceId, ...window });
      await appendAudit(client, {
        actor,
        source: 'admin_ui',
        channel: 'admin_ui',
        action: 'working_hours.add',
        entityType: 'working_hours',
        entityId: row.id,
        after: workingHoursAuditSnapshot(row),
      });
    }

    const rows = await loadWorkingHours(client, resourceId);
    return {
      resourceId,
      windows: rows.filter((row) => row.active).map(workingHoursDto),
      changed: removed.length > 0 || added.length > 0,
      added: added.length,
      removed: removed.length,
    };
  });
}

export async function addCalendarBlock(
  resourceId,
  block,
  { pool, actor, role } = {},
) {
  requireOwner(role);
  requireActor(actor, 'addCalendarBlock');
  requireTransactionalPool(pool, 'addCalendarBlock');
  requireUuid(resourceId, 'resourceId');

  const normalized = validateCalendarBlock(block);

  return withTransaction(pool, async (client) => {
    const resource = await lockResource(client, resourceId);
    if (!resource) notFound(RULES_ERROR.RESOURCE_NOT_FOUND, 'Ресурс не найден.');

    const row = await insertCalendarBlock(client, {
      resourceId,
      ...normalized,
      createdBy: actor,
    });
    await appendAudit(client, {
      actor,
      source: 'admin_ui',
      channel: 'admin_ui',
      action: 'calendar_block.add',
      entityType: 'calendar_block',
      entityId: row.id,
      after: calendarBlockAuditSnapshot(row),
    });

    return { block: mapCalendarBlock(row), created: true };
  });
}

export async function removeCalendarBlock(
  blockId,
  { pool, actor, role } = {},
) {
  requireOwner(role);
  requireActor(actor, 'removeCalendarBlock');
  requireTransactionalPool(pool, 'removeCalendarBlock');
  requireUuid(blockId, 'id');

  return withTransaction(pool, async (client) => {
    const row = await lockCalendarBlockById(client, blockId);
    if (!row) notFound(RULES_ERROR.CALENDAR_BLOCK_NOT_FOUND, 'Блокировка не найдена.');

    const deleted = await deleteCalendarBlock(client, blockId);
    if (!deleted) notFound(RULES_ERROR.CALENDAR_BLOCK_NOT_FOUND, 'Блокировка не найдена.');

    await appendAudit(client, {
      actor,
      source: 'admin_ui',
      channel: 'admin_ui',
      action: 'calendar_block.remove',
      entityType: 'calendar_block',
      entityId: deleted.id,
      before: calendarBlockAuditSnapshot(deleted),
    });

    return { block: mapCalendarBlock(deleted), removed: true };
  });
}

// Настройка меняется только с ожидаемой версией; отсутствующая создаётся с
// версии 1. Триггер archive_setting_version сам сохраняет предыдущее значение.
export async function updateSetting(
  key,
  value,
  { pool, actor, role, expectedVersion = null } = {},
) {
  requireOwner(role);
  requireActor(actor, 'updateSetting');
  requireTransactionalPool(pool, 'updateSetting');
  validateSettingKey(key);
  validateSettingValue(value);
  if (expectedVersion !== null && expectedVersion !== undefined) {
    requireExpectedVersion(expectedVersion);
  }

  try {
    return await withTransaction(pool, async (client) => {
      // Сериализация по ключу: два параллельных create не должны давать
      // недетерминированные 422/23505. Второй увидит готовую строку.
      await lockSettingKey(client, key);
      const existing = await lockSetting(client, key);

      if (!existing) {
        if (expectedVersion !== null && expectedVersion !== undefined) {
          versionConflict();
        }
        const row = await insertSetting(client, { key, value, updatedBy: actor });
        await appendAudit(client, {
          actor,
          source: 'admin_ui',
          channel: 'admin_ui',
          action: 'setting.create',
          entityType: 'setting',
          entityId: key,
          after: settingAuditSnapshot(row),
        });
        return { setting: mapSetting(row), changed: true, created: true };
      }

      const unchanged = canonicalJson(existing.value) === canonicalJson(value);
      if (expectedVersion === null || expectedVersion === undefined) {
        // Повтор create после потерянного ответа: то же значение — no-op.
        // Другое значение без версии менять нельзя.
        if (unchanged) {
          return { setting: mapSetting(existing), changed: false, created: false };
        }
        invalid(
          RULES_ERROR.VERSION_INVALID,
          'expectedVersion',
          'Для изменения настройки нужна ожидаемая версия.',
        );
      }
      if (existing.version !== expectedVersion) versionConflict();
      if (unchanged) {
        return { setting: mapSetting(existing), changed: false, created: false };
      }

      const updated = await updateSettingVersioned(client, {
        key,
        value,
        updatedBy: actor,
        expectedVersion,
      });
      if (!updated) versionConflict();

      await appendAudit(client, {
        actor,
        source: 'admin_ui',
        channel: 'admin_ui',
        action: 'setting.update',
        entityType: 'setting',
        entityId: key,
        before: settingAuditSnapshot(existing),
        after: settingAuditSnapshot(updated),
      });

      return { setting: mapSetting(updated), changed: true, created: false };
    });
  } catch (error) {
    // Параллельное создание той же настройки: один победитель, второй должен
    // перечитать версию, а не получить 500.
    if (error?.code === 'PG_23505') versionConflict();
    throw error;
  }
}
