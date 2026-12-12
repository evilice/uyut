// Контракт поиска заявок (US-02/T-06).
//
// Чистая нормализация фильтров и вычисляемые признаки списка. SQL собирает
// db/requests.js, сценарий — services/request-search.js. HTTP-маршруты
// появятся в US-11/US-13; здесь только доменный контракт и DTO-признаки.
//
// Пустой запрос (без фильтров) — последняя страница заявок: так работает
// лента входящих. Правило «пустой поиск не отдаёт всё» относится к
// публичному поисковому маршруту US-13 и проверяется на его слое.
import {
  FORM_TYPES,
  REQUEST_SOURCES,
  isEmail,
  normalizePhone,
} from './request-contract.js';
import { REQUEST_STATUSES } from './request-status.js';

// Пометка «возможный дубль» в requests.dedupe_hint. Текст для админки
// выбирается на её слое: в БД не хранятся пользовательские ПДн.
export const DEDUPE_HINT_POSSIBLE = 'possible_duplicate';

// Неразобранные заявки: финальные статусы и confirmed уже разобраны.
export const UNTRIAGED_STATUSES = Object.freeze(['new', 'conflict', 'pending']);

export const REQUEST_SEARCH_LIMITS = Object.freeze({
  defaultLimit: 20,
  maxLimit: 100,
  // Глубина offset-пагинации ограничена: глубокие страницы дороги и не
  // нужны админке. Курсорная пагинация US-11 это ограничение снимет.
  maxDepth: 10_000,
});

export const REQUEST_SEARCH_ERROR = Object.freeze({
  QUERY_INVALID: 'search_query_invalid',
  NUMBER_INVALID: 'search_number_invalid',
  NAME_INVALID: 'search_name_invalid',
  CONTACT_INVALID: 'search_contact_invalid',
  STATUS_INVALID: 'search_status_invalid',
  FORM_TYPE_INVALID: 'search_form_type_invalid',
  SOURCE_INVALID: 'search_source_invalid',
  DATE_INVALID: 'search_date_invalid',
  RANGE_INVALID: 'search_range_invalid',
  LIMIT_INVALID: 'search_limit_invalid',
  OFFSET_INVALID: 'search_offset_invalid',
  DEPTH_EXCEEDED: 'search_depth_exceeded',
});

// Доменная ошибка без HTTP-статуса: коды в статусы переводит apps/api
// (US-11/US-13), как и для RequestContractError.
export class RequestSearchError extends Error {
  constructor(code, message, { field = null } = {}) {
    super(message);
    this.name = 'RequestSearchError';
    this.code = code;
    this.field = field;
  }
}

const QUERY_FIELDS = Object.freeze([
  'number',
  'name',
  'contact',
  'statuses',
  'formType',
  'source',
  'createdFrom',
  'createdTo',
  'desiredFrom',
  'desiredTo',
  'limit',
  'offset',
]);

const NAME_MAX = 80;
const CONTACT_MAX = 254;
const CONTACT_PARTIAL_MIN = 3;
// bigint-последовательность: 18 цифр заведомо помещаются в requests.number.
const NUMBER_RE = /^\d{1,18}$/;

function fail(code, field, message) {
  throw new RequestSearchError(code, message, { field });
}

function optionalText(value, field, max, code) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    fail(code, field, `Фильтр ${field} должен быть строкой.`);
  }
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > max) {
    fail(code, field, `Фильтр ${field}: непустая строка до ${max} символов.`);
  }
  return trimmed;
}

// Номер заявки — последовательность, не UUID: публичные ссылки используют
// UUID, а поиск по номеру точный.
function normalizeNumber(value) {
  if (value === null || value === undefined) return null;
  const text = typeof value === 'number' && Number.isInteger(value)
    ? String(value)
    : typeof value === 'string'
      ? value.trim()
      : null;
  if (text === null || !NUMBER_RE.test(text)) {
    fail(REQUEST_SEARCH_ERROR.NUMBER_INVALID, 'number', 'Номер заявки — целое число до 18 цифр.');
  }
  return text;
}

// Полный телефон нормализуется так же, как при сохранении заявки
// (normalizePhone), e-mail — в нижний регистр: поиск идёт по хранимому
// значению. Всё остальное (часть телефона, фрагмент e-mail) — подстрочный
// поиск по нормализованному контакту.
function normalizeContact(value) {
  const trimmed = optionalText(value, 'contact', CONTACT_MAX, REQUEST_SEARCH_ERROR.CONTACT_INVALID);
  if (trimmed === null) return null;
  if (isEmail(trimmed)) return { value: trimmed.toLowerCase(), match: 'exact' };
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length === 11 && (digits[0] === '7' || digits[0] === '8')) {
    return { value: normalizePhone(trimmed), match: 'exact' };
  }
  // Пробелы схлопываются так же, как при сохранении заявки: одинаковые
  // номера с NBSP/двойными пробелами не должны расходиться с поиском.
  const collapsed = trimmed.replace(/\s+/g, ' ');
  if (collapsed.length < CONTACT_PARTIAL_MIN) {
    fail(
      REQUEST_SEARCH_ERROR.CONTACT_INVALID,
      'contact',
      `Часть контакта — не короче ${CONTACT_PARTIAL_MIN} символов.`,
    );
  }
  return { value: collapsed, match: 'partial' };
}

function normalizeStatuses(value) {
  if (value === null || value === undefined) return null;
  const list = Array.isArray(value) ? value : [value];
  if (list.length === 0) {
    fail(REQUEST_SEARCH_ERROR.STATUS_INVALID, 'statuses', 'Список статусов пуст.');
  }
  const seen = new Set();
  for (const status of list) {
    if (!REQUEST_STATUSES.includes(status)) {
      fail(REQUEST_SEARCH_ERROR.STATUS_INVALID, 'statuses', 'Неизвестный статус заявки.');
    }
    seen.add(status);
  }
  return [...seen];
}

function normalizeEnum(value, allowed, field, code) {
  if (value === null || value === undefined) return null;
  if (!allowed.includes(value)) {
    fail(code, field, `Недопустимое значение фильтра ${field}.`);
  }
  return value;
}

// Только ISO-строка или Date: new Date('12/01/2026') молча интерпретировал
// бы неоднозначную дату в US-формате.
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

function normalizeInstant(value, field) {
  if (value === null || value === undefined) return null;
  const invalid = () => fail(
    REQUEST_SEARCH_ERROR.DATE_INVALID,
    field,
    `Фильтр ${field} — корректная дата (ISO-строка или Date).`,
  );
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) invalid();
    return value.toISOString();
  }
  if (typeof value !== 'string' || !ISO_INSTANT_RE.test(value)) invalid();
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) invalid();
  return date.toISOString();
}

function normalizeRange(from, to, fieldFrom, fieldTo) {
  if (from !== null && to !== null && from > to) {
    fail(
      REQUEST_SEARCH_ERROR.RANGE_INVALID,
      fieldFrom,
      'Начало диапазона позже конца.',
    );
  }
}

function normalizeInteger(value, field, code, { min, max, fallback }) {
  if (value === null || value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || (max !== undefined && value > max)) {
    fail(code, field, `Фильтр ${field}: целое число${max !== undefined ? ` от ${min} до ${max}` : ` >= ${min}`}.`);
  }
  return value;
}

// RequestSearchQuery: все ключи присутствуют, отсутствующие фильтры — null.
// Неизвестные ключи отклоняются: опечатка в фильтре не должна молча
// превращаться в «без фильтра» и выдавать лишние заявки.
export function normalizeSearchQuery(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    fail(REQUEST_SEARCH_ERROR.QUERY_INVALID, null, 'Запрос поиска должен быть объектом.');
  }
  for (const key of Object.keys(input)) {
    if (!QUERY_FIELDS.includes(key)) {
      fail(REQUEST_SEARCH_ERROR.QUERY_INVALID, key, `Неизвестный фильтр поиска: ${key}.`);
    }
  }

  const createdFrom = normalizeInstant(input.createdFrom, 'createdFrom');
  const createdTo = normalizeInstant(input.createdTo, 'createdTo');
  const desiredFrom = normalizeInstant(input.desiredFrom, 'desiredFrom');
  const desiredTo = normalizeInstant(input.desiredTo, 'desiredTo');
  normalizeRange(createdFrom, createdTo, 'createdFrom', 'createdTo');
  normalizeRange(desiredFrom, desiredTo, 'desiredFrom', 'desiredTo');

  const limit = normalizeInteger(input.limit, 'limit', REQUEST_SEARCH_ERROR.LIMIT_INVALID, {
    min: 1,
    max: REQUEST_SEARCH_LIMITS.maxLimit,
    fallback: REQUEST_SEARCH_LIMITS.defaultLimit,
  });
  const offset = normalizeInteger(input.offset, 'offset', REQUEST_SEARCH_ERROR.OFFSET_INVALID, {
    min: 0,
    fallback: 0,
  });
  if (offset + limit > REQUEST_SEARCH_LIMITS.maxDepth) {
    fail(
      REQUEST_SEARCH_ERROR.DEPTH_EXCEEDED,
      'offset',
      `Глубина страницы ограничена: offset + limit <= ${REQUEST_SEARCH_LIMITS.maxDepth}.`,
    );
  }

  return {
    number: normalizeNumber(input.number),
    name: optionalText(input.name, 'name', NAME_MAX, REQUEST_SEARCH_ERROR.NAME_INVALID),
    contact: normalizeContact(input.contact),
    statuses: normalizeStatuses(input.statuses),
    formType: normalizeEnum(input.formType, FORM_TYPES, 'formType', REQUEST_SEARCH_ERROR.FORM_TYPE_INVALID),
    source: normalizeEnum(input.source, REQUEST_SOURCES, 'source', REQUEST_SEARCH_ERROR.SOURCE_INVALID),
    createdFrom,
    createdTo,
    desiredFrom,
    desiredTo,
    limit,
    offset,
  };
}

// «Без ответа»: нет ответа администратора (first_response_at) и нет смены
// статуса с создания (заявка всё ещё new). US-11 уточнит признак заметкой
// contacted и окном 24 часа; здесь — базовая вычисляемая версия.
export function isNoResponse(row) {
  return row.first_response_at == null && row.status === 'new';
}

export function isPossibleDuplicate(row) {
  return row.dedupe_hint === DEDUPE_HINT_POSSIBLE;
}
