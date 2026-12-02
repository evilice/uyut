// Каталог событий outbox (US-05/T-02).
//
// Один источник истины для типа, версии и допустимых полей payload. Producer
// не может положить в очередь произвольный объект: неизвестный тип, версия или
// поле — ошибка вызывающего кода. Контакты, имя клиента, комментарий и
// свободный текст в payload не входят, потребитель читает их по requestId.
//
// Типы booking.*, digest.* и reminder.* появятся вместе со своими producer'ами
// в US-04 и US-09. Контракт события от этого не меняется.
import { FORM_TYPES, REQUEST_SOURCES } from './request-contract.js';
import { REQUEST_STATUSES } from './request-status.js';

const ALERT_SEVERITIES = Object.freeze(['warning', 'critical']);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Технический код: без пробелов, кириллицы, @ и +. Этого достаточно для
// reason_code/alerts, но телефон, e-mail и имя не проходят.
const CODE_RE = /^[a-z][a-z0-9_.:-]{0,63}$/;
// dedupe_key — идентификатор бизнес-факта, а не свободный текст. Длина
// ограничена btree-индексом в БД.
const DEDUPE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const MAX_DEDUPE_KEY_LENGTH = 255;
// Строка occurredAt обязана иметь таймзону: без неё new Date трактует время
// в TZ процесса, и одно событие получает разный смысл на разных машинах.
const ISO_INSTANT_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

export const OUTBOX_EVENT_TYPES = Object.freeze({
  REQUEST_CREATED: 'request.created',
  REQUEST_STATUS_CHANGED: 'request.status_changed',
  ALERT_RAISED: 'alert.raised',
});

// Поля описаны декларативно: имя → вид проверки. nullable-поле может
// отсутствовать и нормализуется в null, чтобы payload одной формы события был
// стабильным независимо от вызывающего кода.
export const OUTBOX_EVENT_CATALOG = Object.freeze({
  [OUTBOX_EVENT_TYPES.REQUEST_CREATED]: Object.freeze({
    version: 1,
    fields: Object.freeze({
      requestId: Object.freeze({ kind: 'uuid' }),
      status: Object.freeze({ kind: 'enum', values: REQUEST_STATUSES }),
      source: Object.freeze({ kind: 'enum', values: REQUEST_SOURCES }),
      formType: Object.freeze({ kind: 'enum', values: FORM_TYPES }),
      serviceId: Object.freeze({ kind: 'uuid', nullable: true }),
      resourceId: Object.freeze({ kind: 'uuid', nullable: true }),
    }),
  }),
  [OUTBOX_EVENT_TYPES.REQUEST_STATUS_CHANGED]: Object.freeze({
    version: 1,
    fields: Object.freeze({
      requestId: Object.freeze({ kind: 'uuid' }),
      from: Object.freeze({ kind: 'enum', values: REQUEST_STATUSES }),
      to: Object.freeze({ kind: 'enum', values: REQUEST_STATUSES }),
      // Событие пишется после UPDATE с version + 1: новая версия всегда >= 2.
      version: Object.freeze({ kind: 'integer', min: 2 }),
    }),
  }),
  [OUTBOX_EVENT_TYPES.ALERT_RAISED]: Object.freeze({
    version: 1,
    fields: Object.freeze({
      code: Object.freeze({ kind: 'code' }),
      severity: Object.freeze({ kind: 'enum', values: ALERT_SEVERITIES }),
    }),
  }),
});

const EVENT_KEYS = new Set(['type', 'version', 'dedupeKey', 'payload', 'occurredAt']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateValue(value, definition, path) {
  switch (definition.kind) {
    case 'uuid':
      if (typeof value !== 'string' || !UUID_RE.test(value)) {
        throw new TypeError(`outbox: ${path} должен быть UUID.`);
      }
      return value;
    case 'enum':
      if (typeof value !== 'string' || !definition.values.includes(value)) {
        throw new TypeError(
          `outbox: ${path} должен быть одним из: ${definition.values.join(', ')}.`,
        );
      }
      return value;
    case 'integer':
      if (!Number.isInteger(value) || value < definition.min) {
        throw new TypeError(`outbox: ${path} должен быть целым числом >= ${definition.min}.`);
      }
      return value;
    case 'code':
      if (typeof value !== 'string' || !CODE_RE.test(value)) {
        throw new TypeError(`outbox: ${path} должен быть техническим кодом.`);
      }
      return value;
    default:
      throw new TypeError(`outbox: неизвестная проверка поля ${path}.`);
  }
}

function normalizePayload(type, payload, catalog) {
  if (!isPlainObject(payload)) {
    throw new TypeError(`outbox: payload события ${type} должен быть объектом.`);
  }

  for (const key of Object.keys(payload)) {
    if (!Object.hasOwn(catalog.fields, key)) {
      throw new TypeError(`outbox: поле payload.${key} не разрешено для ${type}.`);
    }
  }

  const result = {};
  for (const [key, definition] of Object.entries(catalog.fields)) {
    const value = payload[key];
    if (value === undefined || value === null) {
      if (definition.nullable) {
        result[key] = null;
        continue;
      }
      throw new TypeError(`outbox: поле payload.${key} обязательно для ${type}.`);
    }
    result[key] = validateValue(value, definition, `payload.${key}`);
  }
  return result;
}

// Приводит событие к контракту `{ type, version, dedupeKey, payload, occurredAt }`
// и проверяет его по каталогу. Возвращает новый объект: вызывающий код не может
// подменить payload после проверки.
export function normalizeOutboxEvent(event = {}) {
  if (!isPlainObject(event)) {
    throw new TypeError('outbox: событие должно быть объектом.');
  }
  for (const key of Object.keys(event)) {
    if (!EVENT_KEYS.has(key)) {
      throw new TypeError(`outbox: неизвестное поле события ${key}.`);
    }
  }

  const { type, version, dedupeKey, payload, occurredAt } = event;
  // hasOwn, а не просто доступ по ключу: '__proto__' и 'constructor' есть в
  // цепочке прототипов и дали бы непонятную ошибку вместо «неизвестный тип».
  const catalog =
    typeof type === 'string' && Object.hasOwn(OUTBOX_EVENT_CATALOG, type)
      ? OUTBOX_EVENT_CATALOG[type]
      : null;
  if (!catalog) {
    throw new TypeError(
      `outbox: неизвестный тип события "${type}". ` +
        `Допустимо: ${Object.keys(OUTBOX_EVENT_CATALOG).join(', ')}.`,
    );
  }
  if (version !== catalog.version) {
    throw new TypeError(
      `outbox: для ${type} ожидается version=${catalog.version}, получено ${version}.`,
    );
  }
  if (
    typeof dedupeKey !== 'string' ||
    dedupeKey.length > MAX_DEDUPE_KEY_LENGTH ||
    !DEDUPE_KEY_RE.test(dedupeKey)
  ) {
    throw new TypeError(
      'outbox: dedupeKey должен быть техническим идентификатором до 255 символов.',
    );
  }

  const occurred =
    occurredAt instanceof Date
      ? occurredAt
      : typeof occurredAt === 'string' && ISO_INSTANT_RE.test(occurredAt)
        ? new Date(occurredAt)
        : null;
  if (!occurred || !Number.isFinite(occurred.getTime())) {
    throw new TypeError('outbox: occurredAt должен быть Date или ISO-датой с таймзоной.');
  }

  return {
    type,
    version,
    dedupeKey,
    payload: normalizePayload(type, payload, catalog),
    occurredAt: occurred.toISOString(),
  };
}
