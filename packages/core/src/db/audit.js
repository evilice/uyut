// Запись в append-only аудит (US-05/T-01).
//
// Helper принимает только клиент, открытый withTransaction: изменение и его
// аудит коммитятся или откатываются вместе (TD-007). Перед вставкой:
//   - before/after фильтруются whitelist'ом полей по типу сущности;
//   - телефоны и e-mail маскируются, свободный текст клиента не проходит;
//   - context принимает только технические коды, без ПДн;
//   - сырой ввод AI/текста заменяется input_hash.
import { createHash } from 'node:crypto';

import { normalizeDatabaseError } from './errors.js';
import { mapAuditEvent } from './mappers.js';
import { TRANSACTION } from './pool.js';

export const AUDIT_SOURCES = new Set([
  'admin_ui',
  'max_callback',
  'max_text',
  'system',
  'ai',
]);

// Источники, для которых сырой ввод запрещён: в аудит идёт только его хеш.
export const HASHED_INPUT_SOURCES = new Set(['ai', 'max_text']);

// Канал — транспорт действия. Набор закрыт, чтобы в поле не попал свободный
// текст с ПДн; расширяется отдельной миграцией вместе с новым каналом.
export const AUDIT_CHANNELS = new Set([
  'admin_ui',
  'max',
  'max_text',
  'site',
  'system',
  'ai',
]);

// Whitelist снимков before/after по типу сущности. Поля названы как в домене
// (camelCase); snake_case из SQL-строк приводится к нему до проверки.
// Контакты, имя клиента, комментарий, адрес и свободный текст сюда не входят.
const REQUEST_FIELDS = new Set([
  'id',
  'number',
  'status',
  'source',
  'formType',
  'consentVersion',
  'serviceId',
  'resourceId',
  'desiredStartAt',
  'people',
  'dedupeHint',
  'assignedTo',
  'assignedAt',
  'version',
]);

const SERVICE_FIELDS = new Set([
  'id',
  'slug',
  'title',
  'kind',
  'durationMin',
  'capacityMin',
  'capacityMax',
  'bufferBeforeMin',
  'bufferAfterMin',
  'price',
  'requiresAddress',
  'active',
  'archivedAt',
  'version',
  // Связь с ресурсами меняется сервисом правил (US-01/T-05): в аудите
  // остаются ID, а не только факт изменения.
  'resourceIds',
]);

const RESOURCE_FIELDS = new Set(['id', 'name', 'active']);

// Снимок обезличивания брони (US-04/T-01): только идентификатор и статус.
// Адрес выезда — ПДн, в аудит не пишется. Поля команд брони добавит
// US-04/T-02 вместе с доменными переходами.
const BOOKING_FIELDS = new Set(['id', 'status', 'version']);

const WORKING_HOURS_FIELDS = new Set([
  'id',
  'resourceId',
  'dayOfWeek',
  'opensAt',
  'closesAt',
  'active',
]);

const CALENDAR_BLOCK_FIELDS = new Set([
  'id',
  'resourceId',
  'startsAt',
  'endsAt',
  'kind',
]);

// note календарной блокировки — свободный текст, поэтому в аудит не пишется.
// Сырое value настройки — произвольный JSON/свободный текст; в append-only
// аудит идёт только хеш, чтобы ПДн нельзя было записать навсегда.
const SETTING_FIELDS = new Set(['key', 'valueHash', 'version']);

// Dead-letter: только метаданные очереди. payload после успешной отправки
// очищен, а до неё может содержать IDs и технические коды, но не ПДн.
// Retention-джоба: только флаги и счётчики, без имён и контактов.
const RETENTION_FIELDS = new Set([
  'dryRun',
  'types',
  'matched',
  'affected',
  'skipped',
]);

const OUTBOX_EVENT_FIELDS = new Set([
  'id',
  'type',
  'version',
  'status',
  'attempts',
  'lastError',
  'nextAttemptAt',
  'sentAt',
]);

export const AUDIT_ENTITY_FIELDS = {
  request: REQUEST_FIELDS,
  booking: BOOKING_FIELDS,
  service: SERVICE_FIELDS,
  resource: RESOURCE_FIELDS,
  working_hours: WORKING_HOURS_FIELDS,
  calendar_block: CALENDAR_BLOCK_FIELDS,
  setting: SETTING_FIELDS,
  outbox_event: OUTBOX_EVENT_FIELDS,
  retention: RETENTION_FIELDS,
};

const ACTION_RE = /^[a-z][a-z0-9_.:-]{0,63}$/;
// Актор — id/роль, а не имя: кириллица, пробелы, @ и + не проходят, чтобы в
// append-only историю не попало имя или контакт.
const ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const CONTEXT_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
// Технический код: без пробелов, @, +, заглавных и кириллицы. Этого достаточно
// для reason_code/intent/tool/result, но телефон, e-mail и имя не проходят.
const CONTEXT_VALUE_RE = /^[a-z0-9][a-z0-9_.:/-]{0,127}$/;
const NESTED_KEY_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const ENTITY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const INPUT_HASH_RE = /^[a-f0-9]{64}$/;
const CONFIRMED_BY_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const MAX_VALUE_DEPTH = 5;

// Телефон: последовательность цифр и телефонных разделителей, 10–15 цифр.
// UUID и длинные hex-идентификаторы защищаются до этой замены, чтобы их
// цифровые хвосты не превращались в телефон.
const PHONE_RE =
  /\+?\d[\d\s().\-\u2010-\u2015\u2212]{8,}\d/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PROTECTED_ID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b[0-9a-f]{16,}\b/gi;

function requireText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`appendAudit: поле ${field} должно быть непустой строкой.`);
  }
  return value;
}

function optionalText(value, field) {
  if (value === null || value === undefined) return null;
  return requireText(value, field);
}

function maskEmail(email) {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${email.slice(0, 1)}***@${email.slice(at + 1)}`;
}

function maskPhone(match) {
  const digits = match.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return match;
  const tail = digits.slice(-2);
  // Российские номера приводятся к одному виду независимо от 7/8/+7.
  if (digits.startsWith('7') || digits.startsWith('8')) return `+7 *** ** ${tail}`;
  return `*** ** ${tail}`;
}

function maskPhones(text) {
  return text.replace(PHONE_RE, maskPhone);
}

// Маскирование контактов до записи: append-only историю нельзя исправить
// позже, поэтому маска применяется на входе. E-mail маскируется до защиты
// идентификаторов, иначе hex/UUID в local part скрывает адрес. UUID и длинные
// hex-идентификаторы временно исключаются из телефонной замены, иначе их
// цифровой хвост выглядит телефоном.
export function maskContacts(text) {
  if (typeof text !== 'string' || text === '') return text;
  const maskedEmails = text.replace(EMAIL_RE, maskEmail);
  const parts = maskedEmails.split(PROTECTED_ID_RE);
  const protectedIds = maskedEmails.match(PROTECTED_ID_RE) ?? [];
  let result = maskPhones(parts[0]);
  for (let index = 0; index < protectedIds.length; index += 1) {
    result += protectedIds[index] + maskPhones(parts[index + 1]);
  }
  return result;
}

// Стабильный JSON, чтобы один и тот же ввод давал одинаковый хеш независимо
// от порядка ключей.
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

// Хеш сырого ввода AI/текста. Строка хешируется как есть, объект — стабильным
// JSON. Восстановить ПДн из хеша нельзя.
export function hashAuditInput(value) {
  const payload = typeof value === 'string' ? value : canonicalJson(value);
  return createHash('sha256').update(payload).digest('hex');
}

function toCamel(key) {
  return key.replace(/_([a-z0-9])/g, (_, char) => char.toUpperCase());
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeValue(value, depth = 0) {
  if (depth > MAX_VALUE_DEPTH) {
    throw new TypeError('appendAudit: значение before/after вложено слишком глубоко.');
  }
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string') return maskContacts(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('appendAudit: before/after не может содержать NaN или Infinity.');
    }
    return value;
  }
  if (type === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1));
  }
  if (isPlainObject(value)) {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (!NESTED_KEY_RE.test(key)) {
        throw new TypeError(`appendAudit: недопустимый ключ вложенного объекта: ${key}.`);
      }
      result[key] = sanitizeValue(item, depth + 1);
    }
    return result;
  }
  throw new TypeError('appendAudit: before/after должен состоять из JSON-значений.');
}

// before/after — не произвольный JSON, а снимок только разрешённых полей
// сущности. Неизвестное поле — ошибка вызывающего кода, а не молчаливое
// отбрасывание: иначе ПДн можно потерять из виду.
function sanitizeSnapshot(value, entityType, field) {
  if (value === null || value === undefined) return null;
  if (!isPlainObject(value)) {
    throw new TypeError(`appendAudit: поле ${field} должно быть объектом или null.`);
  }

  const fields = AUDIT_ENTITY_FIELDS[entityType];
  if (!fields) {
    throw new TypeError(
      `appendAudit: неизвестный entityType "${entityType}". ` +
        `Допустимо: ${Object.keys(AUDIT_ENTITY_FIELDS).join(', ')}.`,
    );
  }

  const result = {};
  for (const [rawKey, rawValue] of Object.entries(value)) {
    const key = toCamel(rawKey);
    if (!fields.has(key)) {
      throw new TypeError(
        `appendAudit: поле ${field}.${rawKey} не разрешено для сущности ${entityType}.`,
      );
    }
    result[key] = sanitizeValue(rawValue);
  }
  return result;
}

function sanitizeContextValue(value, depth) {
  if (depth > MAX_VALUE_DEPTH) {
    throw new TypeError('appendAudit: context вложен слишком глубоко.');
  }
  if (value === null) return null;
  const type = typeof value;
  if (type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('appendAudit: context не может содержать NaN или Infinity.');
    }
    // Числовой телефон не должен проскочить только потому, что это number.
    if (maskContacts(String(value)) !== String(value)) {
      throw new TypeError(
        'appendAudit: context содержит телефон; используйте технический код.',
      );
    }
    return value;
  }
  if (type === 'string') {
    if (!CONTEXT_VALUE_RE.test(value)) {
      throw new TypeError(
        'appendAudit: context содержит свободный текст или ПДн; используйте технический код.',
      );
    }
    if (maskContacts(value) !== value) {
      throw new TypeError(
        'appendAudit: context содержит телефон; используйте технический код.',
      );
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeContextValue(item, depth + 1));
  }
  if (isPlainObject(value)) {
    return sanitizeContextObject(value, depth + 1);
  }
  throw new TypeError('appendAudit: context должен состоять из JSON-значений.');
}

function sanitizeContextObject(value, depth) {
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (!CONTEXT_KEY_RE.test(key)) {
      throw new TypeError(`appendAudit: ключ context.${key} должен быть техническим кодом.`);
    }
    result[key] = sanitizeContextValue(item, depth);
  }
  return result;
}

// context — причины, intent/tool/result и другие технические коды. Свободный
// текст запрещён: причину с именем или телефоном нельзя будет удалить из
// append-only истории.
function sanitizeContext(value) {
  if (value === null || value === undefined) return null;
  if (!isPlainObject(value)) {
    throw new TypeError('appendAudit: поле context должно быть объектом или null.');
  }
  return sanitizeContextObject(value, 0);
}

// Ошибки записи аудита считаются в процессе по техническому коду ошибки:
// без SQL, значений и ПДн. Счётчик кумулятивный с момента старта процесса;
// экспорт — в метриках US-23/T-04 (TD-015).
const writeErrors = new Map();

export function getAuditWriteErrors() {
  return [...writeErrors]
    .map(([code, errors]) => ({ code, errors }))
    .sort((left, right) => left.code.localeCompare(right.code));
}

export async function appendAudit(client, event = {}) {
  if (!client || typeof client.query !== 'function') {
    throw new TypeError('appendAudit: нужен клиент транзакции (client из withTransaction).');
  }
  // Пул тоже умеет query, но выполнит INSERT вне транзакции изменения.
  // Символ transaction-контекста выставляет только withTransaction.
  if (client[TRANSACTION] !== true) {
    throw new TypeError(
      'appendAudit: нужен клиент из withTransaction; вне транзакции аудит не пишется.',
    );
  }

  const {
    source,
    action,
    entityType,
    entityId = null,
    before = null,
    after = null,
    channel = null,
    context = null,
    inputHash = null,
    confirmedBy = null,
  } = event;

  if (!AUDIT_SOURCES.has(source)) {
    throw new TypeError(
      `appendAudit: source должен быть одним из: ${[...AUDIT_SOURCES].join(', ')}.`,
    );
  }
  if (!AUDIT_ENTITY_FIELDS[entityType]) {
    throw new TypeError(
      `appendAudit: неизвестный entityType "${entityType}". ` +
        `Допустимо: ${Object.keys(AUDIT_ENTITY_FIELDS).join(', ')}.`,
    );
  }
  // Системный актор — только для source=system; действие администратора без
  // actor нельзя приписать никому.
  const actor = event.actor ?? (source === 'system' ? 'system' : undefined);
  requireText(actor, 'actor');
  if (!ACTOR_RE.test(actor)) {
    throw new TypeError(
      'appendAudit: actor должен быть идентификатором/ролью, без имени и контактов.',
    );
  }
  requireText(action, 'action');
  if (!ACTION_RE.test(action)) {
    throw new TypeError('appendAudit: action должен быть техническим кодом.');
  }
  if (entityId !== null && (typeof entityId !== 'string' || !ENTITY_ID_RE.test(entityId))) {
    throw new TypeError(
      'appendAudit: entityId должен быть строковым идентификатором, без имени и контактов.',
    );
  }

  if (channel !== null && !AUDIT_CHANNELS.has(channel)) {
    throw new TypeError(
      `appendAudit: channel должен быть одним из: ${[...AUDIT_CHANNELS].join(', ')}.`,
    );
  }

  const beforeJson = sanitizeSnapshot(before, entityType, 'before');
  const afterJson = sanitizeSnapshot(after, entityType, 'after');
  const contextJson = sanitizeContext(context);

  const normalizedInputHash = optionalText(inputHash, 'inputHash');
  if (normalizedInputHash !== null && !INPUT_HASH_RE.test(normalizedInputHash)) {
    throw new TypeError('appendAudit: inputHash должен быть sha256 в нижнем регистре hex.');
  }
  // Для AI и текстовых команд сырой ввод недопустим: без хеша событие нельзя
  // разобрать, а хранить текст с ПДн нельзя.
  if (HASHED_INPUT_SOURCES.has(source) && normalizedInputHash === null) {
    throw new TypeError(`appendAudit: для source=${source} обязателен inputHash.`);
  }

  const normalizedConfirmedBy = optionalText(confirmedBy, 'confirmedBy');
  if (normalizedConfirmedBy !== null && !CONFIRMED_BY_RE.test(normalizedConfirmedBy)) {
    throw new TypeError(
      'appendAudit: confirmedBy должен быть идентификатором администратора, без имени и e-mail.',
    );
  }

  try {
    const { rows } = await client.query(
      `INSERT INTO audit_events (
         actor, source, action, entity_type, entity_id, "before", "after",
         channel, context, input_hash, confirmed_by
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9::jsonb, $10, $11)
       RETURNING id, actor, source, action, entity_type, entity_id, "before", "after",
                 channel, context, input_hash, confirmed_by, created_at`,
      [
        actor,
        source,
        action,
        entityType,
        entityId,
        beforeJson === null ? null : JSON.stringify(beforeJson),
        afterJson === null ? null : JSON.stringify(afterJson),
        channel,
        contextJson === null ? null : JSON.stringify(contextJson),
        normalizedInputHash,
        normalizedConfirmedBy,
      ],
    );
    return mapAuditEvent(rows[0]);
  } catch (error) {
    const normalized = normalizeDatabaseError(error);
    const code =
      typeof normalized?.code === 'string' && normalized.code !== ''
        ? normalized.code
        : typeof normalized?.name === 'string' && normalized.name !== ''
          ? normalized.name
          : 'unknown';
    writeErrors.set(code, (writeErrors.get(code) ?? 0) + 1);
    throw normalized;
  }
}
