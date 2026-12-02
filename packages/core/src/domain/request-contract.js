// Структурированный контракт заявки (US-02/T-02).
//
// Один источник проверки и нормализации для сайта, админки и тестов.
// HTTP-адаптер старого /api/feedback переводит результат в прежние тексты и
// `field`, а новый API использует `code`/`field`/`message` напрямую.
//
// Вход — данные формы как есть. Выход:
//   { ok: true, value }  — нормализованная заявка;
//   { ok: false, code, field, message } — контрактная ошибка.
// Honeypot возвращает code `honeypot` до остальных проверок: запись не
// создаётся, но клиенту можно ответить успехом.

import { nowInSaratov, zonedDateTimeToUtc } from './time.js';

export class RequestContractError extends Error {
  constructor(code, field, message) {
    super(message);
    this.name = 'RequestContractError';
    this.code = code;
    this.field = field;
  }
}

export const REQUEST_ERROR = Object.freeze({
  HONEYPOT: 'honeypot',
  SOURCE_INVALID: 'source_invalid',
  FORM_TYPE_INVALID: 'form_type_invalid',
  CONSENT_REQUIRED: 'consent_required',
  CONSENT_VERSION_REQUIRED: 'consent_version_required',
  NAME_REQUIRED: 'name_required',
  NAME_TOO_LONG: 'name_too_long',
  CONTACT_INVALID: 'contact_invalid',
  PHONE_REQUIRED: 'phone_required',
  PHONE_INVALID: 'phone_invalid',
  PHONE_TOO_LONG: 'phone_too_long',
  EMAIL_REQUIRED: 'email_required',
  EMAIL_INVALID: 'email_invalid',
  EMAIL_TOO_LONG: 'email_too_long',
  WORKSHOP_TOO_LONG: 'workshop_too_long',
  PEOPLE_INVALID: 'people_invalid',
  DATE_INVALID: 'date_invalid',
  DATE_PAST: 'date_past',
  FORMAT_INVALID: 'format_invalid',
  FORMAT_TOO_LONG: 'format_too_long',
  GUESTS_INVALID: 'guests_invalid',
  EVENT_DATE_INVALID: 'event_date_invalid',
  EVENT_DATE_PAST: 'event_date_past',
  PLACE_TOO_LONG: 'place_too_long',
  SUM_INVALID: 'sum_invalid',
  COMMENT_TOO_LONG: 'comment_too_long',
  SERVICE_UNAVAILABLE: 'service_unavailable',
  REFERENCE_INVALID: 'reference_invalid',
});

export const REQUEST_SOURCES = Object.freeze(['site', 'admin']);
export const FORM_TYPES = Object.freeze(['booking', 'event', 'certificate']);

// Метки формы → значения requests.contact_type.
export const CONTACT_TYPES = Object.freeze({
  'Телефон': 'phone',
  Telegram: 'telegram',
  MAX: 'max',
  'E-mail': 'email',
});
export const CONTACT_LABELS = Object.freeze(
  Object.fromEntries(Object.entries(CONTACT_TYPES).map(([label, type]) => [type, label])),
);

export const EVENT_FORMATS = Object.freeze([
  'Детский день рождения',
  'День рождения для взрослых',
  'Девичник / встреча',
  'Корпоратив',
  'Выездной мастер-класс',
]);

// Версия текста согласия для старой формы, которая ещё не передаёт её полем.
// Новый API обязан передать версию явно; US-24/T-01 заменит константу
// реестром `consent_versions`.
export const CURRENT_CONSENT_VERSION = '2026-11-29';

const MESSAGES = Object.freeze({
  sourceInvalid: 'Некорректный источник заявки.',
  formType: 'Выберите тип заявки.',
  consent: 'Необходимо согласие на обработку персональных данных.',
  consentVersion: 'Не указана версия согласия.',
  name: 'Укажите имя.',
  contact: 'Выберите способ связи.',
  phoneRequired: 'Укажите телефон.',
  phoneInvalid: 'Укажите корректный номер телефона.',
  emailRequired: 'Укажите адрес электронной почты.',
  emailInvalid: 'Укажите корректный адрес электронной почты.',
  format: 'Выберите формат мероприятия.',
  people: 'Укажите количество участников от 1 до 50.',
  guests: 'Укажите количество гостей от 2 до 100.',
  sum: 'Укажите сумму сертификата от 500 до 100 000 ₽ (шаг 100 ₽).',
  dateInvalid: 'Укажите корректную дату и время.',
  datePast: 'Дата и время не могут быть в прошлом.',
  eventDateInvalid: 'Укажите корректную дату.',
  eventDatePast: 'Дата не может быть в прошлом.',
  serviceUnavailable: 'Услуга недоступна.',
  referenceInvalid: 'Некорректная ссылка на услугу или ресурс.',
});

const TOO_LONG = Object.freeze({
  name: { code: REQUEST_ERROR.NAME_TOO_LONG, message: 'Поле «Имя» слишком длинное.' },
  phone: { code: REQUEST_ERROR.PHONE_TOO_LONG, message: 'Поле «Телефон» слишком длинное.' },
  email: { code: REQUEST_ERROR.EMAIL_TOO_LONG, message: 'Поле «E-mail» слишком длинное.' },
  workshop: { code: REQUEST_ERROR.WORKSHOP_TOO_LONG, message: 'Поле «Мастер-класс» слишком длинное.' },
  format: { code: REQUEST_ERROR.FORMAT_TOO_LONG, message: 'Поле «format» слишком длинное.' },
  place: { code: REQUEST_ERROR.PLACE_TOO_LONG, message: 'Поле «Место проведения» слишком длинное.' },
  comment: { code: REQUEST_ERROR.COMMENT_TOO_LONG, message: 'Поле «Комментарий» слишком длинное.' },
});

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
// JSONB не принимает NUL и плохие UTF-16; нормализованные поля чистятся
// readField, но payload обязан остаться безопасным для вставки.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const MAX_REFERENCE_LENGTH = 255;

function sanitizeString(value) {
  return String(value)
    .replace(CONTROL_CHARS, '')
    .replace(LONE_SURROGATE, '\uFFFD');
}

function copyRaw(target, data, names) {
  for (const name of names) {
    const value = data?.[name];
    if (typeof value === 'string') {
      target[name] = sanitizeString(value);
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      target[name] = value;
    }
  }
}

// Внутренние ссылки на услугу/ресурс: первый непустой алиас, очищенный и
// ограниченный по длине. Публичной формы эти поля не касаются, но контракт
// не должен протаскивать произвольную строку в serviceRef/payload.
function readReference(data, names) {
  let selected = '';
  for (const name of names) {
    const value = readRaw(data, name);
    if (value === '') continue;
    const sanitized = sanitizeString(value);
    // NUL-only алиас не должен скрывать следующий валидный alias.
    if (sanitized === '') continue;
    if ([...sanitized].length > MAX_REFERENCE_LENGTH) {
      fail(REQUEST_ERROR.REFERENCE_INVALID, name, MESSAGES.referenceInvalid);
    }
    if (selected === '') selected = sanitized;
  }
  return selected;
}

function fail(code, field, message) {
  throw new RequestContractError(code, field, message);
}

// Чтение поля: строка/конечное число → нормализованная строка, иначе ''.
// multiline сохраняет \n; однострочные поля схлопывают переносы в пробел.
export function readField(data, name, label, max, { multiline = false } = {}) {
  const raw = data?.[name];
  let value;
  if (typeof raw === 'string') value = raw;
  else if (typeof raw === 'number' && Number.isFinite(raw)) value = String(raw);
  else value = '';
  value = value.trim().replace(/\r\n?/g, '\n');
  if (multiline) {
    value = value.replace(/\t/g, ' ').replace(CONTROL_CHARS, '');
  } else {
    value = value.replace(/[\n\t]+/g, ' ').replace(CONTROL_CHARS, '');
  }
  value = value.replace(LONE_SURROGATE, '\uFFFD');
  if ([...value].length > max) {
    const tooLong = TOO_LONG[label];
    fail(
      tooLong?.code ?? `${name}_too_long`,
      name,
      tooLong?.message ?? `Поле «${label}» слишком длинное.`,
    );
  }
  return value;
}

// Сырое чтение поля без сообщения о длине: для полей, у которых в каталоге
// ошибок нет текста «слишком длинное» (formType, contact, числа, даты).
function readRaw(data, name) {
  const raw = data?.[name];
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return '';
}

// Нормализация RU-номера: 11 цифр с 8/7 → +7 (XXX) XXX-XX-XX.
// Остальные корректные номера (10–15 цифр) проходят без изменений.
export function normalizePhone(value) {
  const digits = String(value).replace(/\D/g, '');
  if (digits.length === 11 && (digits[0] === '8' || digits[0] === '7')) {
    return `+7 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7, 9)}-${digits.slice(9, 11)}`;
  }
  return String(value).trim();
}

// HTML5-regex для type=email (WHATWG), без флагов.
const EMAIL_RE =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

// Телефон состоит только из цифр и телефонных разделителей. Пробельные
// символы (включая NBSP/Unicode) нормализуются в один ASCII-пробел до проверки.
// Количество цифр проверяется отдельно; буквы и произвольный текст (TD-013)
// не проходят.
const PHONE_RE = /^[\d ()+\-.]*$/;

export function isEmail(value) {
  return EMAIL_RE.test(String(value));
}

// Календарная проверка без TZ сервера: компоненты UTC должны совпасть.
function isCalendarDate(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function checkDate(value, now) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  const hour = match ? +match[4] : -1;
  const minute = match ? +match[5] : -1;
  const valid =
    match &&
    isCalendarDate(+match[1], +match[2], +match[3]) &&
    hour >= 11 && hour <= 18 &&
    (minute === 0 || minute === 30);
  if (!valid) {
    fail(REQUEST_ERROR.DATE_INVALID, 'date', MESSAGES.dateInvalid);
  }
  const { ymd, hm } = nowInSaratov(now);
  if (value < `${ymd}T${hm}`) {
    fail(REQUEST_ERROR.DATE_PAST, 'date', MESSAGES.datePast);
  }
}

function checkEventDate(value, now) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match || !isCalendarDate(+match[1], +match[2], +match[3])) {
    fail(REQUEST_ERROR.EVENT_DATE_INVALID, 'eventDate', MESSAGES.eventDateInvalid);
  }
  if (value < nowInSaratov(now).ymd) {
    fail(REQUEST_ERROR.EVENT_DATE_PAST, 'eventDate', MESSAGES.eventDatePast);
  }
}

function readCount(data, name, min, max, message, code) {
  const value = readRaw(data, name);
  if (value === '') return '';
  if (!/^\d+$/.test(value)) {
    fail(code, name, message);
  }
  const num = Number(value);
  if (num < min || num > max) {
    fail(code, name, message);
  }
  return value;
}

// Поиск услуги по id/slug/названию в уже загруженном справочнике. Функция
// чистая: БД и кэш передаёт вызывающий слой (T-03). Неоднозначное название не
// угадывается — остаётся без service_id.
export function resolveServiceReference(reference, services = []) {
  const ref = typeof reference === 'string' ? reference.trim() : '';
  if (ref === '') return null;
  const catalog = Array.isArray(services) ? services : [];
  const matches = catalog.filter(
    (service) => service && (service.id === ref || service.slug === ref || service.title === ref),
  );
  if (matches.length !== 1) return null;
  const service = matches[0];
  if (service.active === false) {
    fail(REQUEST_ERROR.SERVICE_UNAVAILABLE, 'serviceId', MESSAGES.serviceUnavailable);
  }
  return {
    id: service.id ?? null,
    slug: service.slug ?? null,
    title: service.title ?? null,
  };
}

// Поиск ресурса по id/названию в загруженном справочнике. Как и у услуги,
// неоднозначное имя не угадывается. Неактивный ресурс не связывается с заявкой:
// отдельного кода ошибки в контракте формы нет.
export function resolveResourceReference(reference, resources = []) {
  const ref = typeof reference === 'string' ? reference.trim() : '';
  if (ref === '') return null;
  const catalog = Array.isArray(resources) ? resources : [];
  const matches = catalog.filter(
    (resource) => resource && (resource.id === ref || resource.name === ref),
  );
  if (matches.length !== 1) return null;
  const resource = matches[0];
  if (resource.active === false) return null;
  return {
    id: resource.id ?? null,
    name: resource.name ?? null,
  };
}

function buildValue(data, { now, source, consentVersion, services }) {
  if (!REQUEST_SOURCES.includes(source)) {
    fail(REQUEST_ERROR.SOURCE_INVALID, 'source', MESSAGES.sourceInvalid);
  }

  const formType = readRaw(data, 'formType');
  if (!FORM_TYPES.includes(formType)) {
    fail(REQUEST_ERROR.FORM_TYPE_INVALID, 'formType', MESSAGES.formType);
  }
  if (readRaw(data, 'personalDataConsent') !== 'Да') {
    fail(REQUEST_ERROR.CONSENT_REQUIRED, 'personalDataConsent', MESSAGES.consent);
  }

  const version = readRaw({ consentVersion }, 'consentVersion');
  if (version === '') {
    fail(REQUEST_ERROR.CONSENT_VERSION_REQUIRED, 'consentVersion', MESSAGES.consentVersion);
  }

  let contactLabel = readRaw(data, 'contact');
  if (contactLabel === '') contactLabel = 'Телефон';
  // hasOwn, а не truthy: иначе contact="toString" проходит через prototype chain.
  if (!Object.hasOwn(CONTACT_TYPES, contactLabel)) {
    fail(REQUEST_ERROR.CONTACT_INVALID, 'contact', MESSAGES.contact);
  }
  const contactType = CONTACT_TYPES[contactLabel];

  const clientName = readField(data, 'name', 'name', 80);
  if (clientName === '') {
    fail(REQUEST_ERROR.NAME_REQUIRED, 'name', MESSAGES.name);
  }

  // Активен ровно один канал связи: неактивное поле не читается и не попадает
  // в сырой снимок payload.
  let phone = '';
  let email = '';
  if (contactType === 'email') {
    email = readField(data, 'email', 'email', 254).toLowerCase();
    if (email === '') {
      fail(REQUEST_ERROR.EMAIL_REQUIRED, 'email', MESSAGES.emailRequired);
    }
    if (!isEmail(email)) {
      fail(REQUEST_ERROR.EMAIL_INVALID, 'email', MESSAGES.emailInvalid);
    }
  } else {
    // Телефон — строковое поле. JSON-число (в том числе дробное или
    // отрицательное) не является телефоном и не должно проходить через
    // общее приведение readField.
    const rawPhone = data?.phone;
    if (rawPhone !== undefined && rawPhone !== null && typeof rawPhone !== 'string') {
      fail(REQUEST_ERROR.PHONE_INVALID, 'phone', MESSAGES.phoneInvalid);
    }
    phone = readField(data, 'phone', 'phone', 25);
    if (phone === '') {
      fail(REQUEST_ERROR.PHONE_REQUIRED, 'phone', MESSAGES.phoneRequired);
    }
    // NBSP и другие Unicode-пробелы не должны делать одинаковые номера
    // разными для поиска; контрольные символы уже убраны readField.
    phone = phone.replace(/\s+/g, ' ');
    const digits = phone.replace(/\D/g, '');
    if (!PHONE_RE.test(phone) || digits.length < 10 || digits.length > 15) {
      fail(REQUEST_ERROR.PHONE_INVALID, 'phone', MESSAGES.phoneInvalid);
    }
    phone = normalizePhone(phone);
  }

  const commentText = readField(data, 'comment', 'comment', 1500, { multiline: true });
  const comment = commentText === '' ? null : commentText;

  const fields = {};
  const payload = {};
  copyRaw(payload, data, ['formType', 'name', 'contact', 'comment', 'personalDataConsent']);
  if (contactType === 'email') copyRaw(payload, data, ['email']);
  else copyRaw(payload, data, ['phone']);

  let people = 1;
  let address = null;
  let priceSnapshot = null;
  let desiredStartAt = null;

  if (formType === 'booking') {
    fields.workshop = readField(data, 'workshop', 'workshop', 120);
    const peopleRaw = readCount(
      data, 'people', 1, 50, MESSAGES.people, REQUEST_ERROR.PEOPLE_INVALID,
    );
    people = peopleRaw === '' ? 1 : Number(peopleRaw);
    fields.date = readRaw(data, 'date');
    if (fields.date !== '') checkDate(fields.date, now);
    desiredStartAt = fields.date === '' ? null : zonedDateTimeToUtc(fields.date);
    copyRaw(payload, data, ['workshop', 'people', 'date']);
  } else if (formType === 'event') {
    fields.format = readField(data, 'format', 'format', 60);
    if (!EVENT_FORMATS.includes(fields.format)) {
      fail(REQUEST_ERROR.FORMAT_INVALID, 'format', MESSAGES.format);
    }
    fields.guests = readCount(
      data, 'guests', 2, 100, MESSAGES.guests, REQUEST_ERROR.GUESTS_INVALID,
    );
    people = fields.guests === '' ? 1 : Number(fields.guests);
    fields.eventDate = readRaw(data, 'eventDate');
    if (fields.eventDate !== '') checkEventDate(fields.eventDate, now);
    // У мероприятия известна дата, но не время. desired_start_at не выдумываем:
    // иначе лид выглядел бы как старт в 00:00 и мог попасть в слоты/конфликты.
    // Дата остаётся структурированной в fields.eventDate.
    desiredStartAt = null;
    fields.place = readField(data, 'place', 'place', 200);
    address = fields.place === '' ? null : fields.place;
    copyRaw(payload, data, ['format', 'guests', 'eventDate', 'place']);
  } else {
    fields.sum = readRaw(data, 'sum');
    if (fields.sum !== '') {
      const num = Number(fields.sum);
      if (
        !/^\d+$/.test(fields.sum) ||
        num < 500 || num > 100000 ||
        (num - 500) % 100 !== 0
      ) {
        fail(REQUEST_ERROR.SUM_INVALID, 'sum', MESSAGES.sum);
      }
    }
    priceSnapshot = fields.sum === '' ? null : fields.sum;
    copyRaw(payload, data, ['sum']);
  }

  const serviceRef = readReference(data, ['serviceId', 'service_id', 'serviceSlug', 'service']) ||
    (formType === 'booking' ? fields.workshop : '');
  const service = resolveServiceReference(serviceRef, services);
  const resourceRef = readReference(data, ['resourceId', 'resource_id', 'resourceSlug', 'resource']);
  copyRaw(payload, data, [
    'serviceId', 'service_id', 'serviceSlug', 'service',
    'resourceId', 'resource_id', 'resourceSlug', 'resource',
  ]);

  return {
    source,
    formType,
    clientName,
    contactType,
    contactValue: contactType === 'email' ? email : phone,
    comment,
    consentVersion: version,
    serviceId: service?.id ?? null,
    serviceSlug: service?.slug ?? null,
    serviceRef: serviceRef === '' ? null : serviceRef,
    resourceRef: resourceRef === '' ? null : resourceRef,
    desiredStartAt,
    people,
    address,
    priceSnapshot,
    fields,
    payload,
  };
}

export function normalizeRequest(input, {
  now = new Date(),
  source = 'site',
  consentVersion,
  services = [],
} = {}) {
  const data = input && typeof input === 'object' && !Array.isArray(input) ? input : {};

  // Honeypot проверяется до всех остальных проверок и до записи в БД.
  const honey = data._honey;
  if (typeof honey === 'string' && honey.trim() !== '') {
    return { ok: false, code: REQUEST_ERROR.HONEYPOT, field: null, message: null };
  }

  try {
    return {
      ok: true,
      value: buildValue(data, { now, source, consentVersion, services }),
    };
  } catch (error) {
    if (error instanceof RequestContractError) {
      return {
        ok: false,
        code: error.code,
        field: error.field ?? null,
        message: error.message,
      };
    }
    throw error;
  }
}
