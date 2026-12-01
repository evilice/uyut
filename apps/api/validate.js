// Валидация payload по контракту заявки (docs/backend.md). Тексты 422 —
// только из каталога ошибок. Сервер не доверяет клиенту: обязательность,
// диапазоны, белые списки и длины проверяются повторно; молчаливого
// обрезания нет — только 422.
import { nowInSaratov } from './time.js';

export class ValidationError extends Error {
  constructor(message, field) {
    super(message);
    this.name = 'ValidationError';
    this.field = field;
    this.status = 422;
  }
}

const TOO_LONG = {
  name: 'Поле «Имя» слишком длинное.',
  phone: 'Поле «Телефон» слишком длинное.',
  email: 'Поле «E-mail» слишком длинное.',
  workshop: 'Поле «Мастер-класс» слишком длинное.',
  place: 'Поле «Место проведения» слишком длинное.',
  comment: 'Поле «Комментарий» слишком длинное.',
};

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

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
  if ([...value].length > max) {
    throw new ValidationError(TOO_LONG[label] ?? `Поле «${label}» слишком длинное.`, name);
  }
  return value;
}

// Сырое чтение поля без сообщения о длине: для полей, у которых в каталоге
// каталоге ошибок нет текста «слишком длинное» (formType, contact, числа, даты).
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

export function isEmail(value) {
  return EMAIL_RE.test(String(value));
}

const FORM_TYPES = ['booking', 'event', 'certificate'];
const CONTACTS = ['Телефон', 'Telegram', 'MAX', 'E-mail'];
const EVENT_FORMATS = [
  'Детский день рождения',
  'День рождения для взрослых',
  'Девичник / встреча',
  'Корпоратив',
  'Выездной мастер-класс',
];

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
    throw new ValidationError('Укажите корректную дату и время.', 'date');
  }
  const { ymd, hm } = nowInSaratov(now);
  if (value < `${ymd}T${hm}`) {
    throw new ValidationError('Дата и время не могут быть в прошлом.', 'date');
  }
}

function checkEventDate(value, now) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match || !isCalendarDate(+match[1], +match[2], +match[3])) {
    throw new ValidationError('Укажите корректную дату.', 'eventDate');
  }
  if (value < nowInSaratov(now).ymd) {
    throw new ValidationError('Дата не может быть в прошлом.', 'eventDate');
  }
}

function readCount(data, name, min, max, message) {
  const value = readRaw(data, name);
  if (value === '') return '';
  if (!/^\d+$/.test(value)) {
    throw new ValidationError(message, name);
  }
  const num = Number(value);
  if (num < min || num > max) {
    throw new ValidationError(message, name);
  }
  return value;
}

export function validatePayload(data, { now = new Date() } = {}) {
  // Honeypot проверяется до всех остальных проверок.
  const honey = data?._honey;
  if (typeof honey === 'string' && honey.trim() !== '') {
    return { honeypot: true };
  }

  const formType = readRaw(data, 'formType');
  if (!FORM_TYPES.includes(formType)) {
    throw new ValidationError('Выберите тип заявки.', 'formType');
  }
  if (readRaw(data, 'personalDataConsent') !== 'Да') {
    throw new ValidationError('Необходимо согласие на обработку персональных данных.', 'personalDataConsent');
  }

  let contact = readRaw(data, 'contact');
  if (contact === '') contact = 'Телефон';
  if (!CONTACTS.includes(contact)) {
    throw new ValidationError('Выберите способ связи.', 'contact');
  }

  const name = readField(data, 'name', 'name', 80);
  if (name === '') {
    throw new ValidationError('Укажите имя.', 'name');
  }

  // Активен ровно один канал связи: неактивное поле не читается.
  let phone = '';
  let email = '';
  if (contact === 'E-mail') {
    email = readField(data, 'email', 'email', 254);
    if (email === '') {
      throw new ValidationError('Укажите адрес электронной почты.', 'email');
    }
    if (!isEmail(email)) {
      throw new ValidationError('Укажите корректный адрес электронной почты.', 'email');
    }
  } else {
    phone = readField(data, 'phone', 'phone', 25);
    if (phone === '') {
      throw new ValidationError('Укажите телефон.', 'phone');
    }
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) {
      throw new ValidationError('Укажите корректный номер телефона.', 'phone');
    }
    phone = normalizePhone(phone);
  }

  const comment = readField(data, 'comment', 'comment', 1500, { multiline: true });

  const result = {
    formType,
    name,
    contact,
    phone,
    email,
    comment,
    personalDataConsent: 'Да',
  };

  if (formType === 'booking') {
    result.workshop = readField(data, 'workshop', 'workshop', 120);
    result.people = readCount(data, 'people', 1, 50, 'Укажите количество участников от 1 до 50.') || '1';
    result.date = readRaw(data, 'date');
    if (result.date !== '') checkDate(result.date, now);
  } else if (formType === 'event') {
    result.format = readField(data, 'format', 'format', 60);
    if (!EVENT_FORMATS.includes(result.format)) {
      throw new ValidationError('Выберите формат мероприятия.', 'format');
    }
    result.guests = readCount(data, 'guests', 2, 100, 'Укажите количество гостей от 2 до 100.');
    result.eventDate = readRaw(data, 'eventDate');
    if (result.eventDate !== '') checkEventDate(result.eventDate, now);
    result.place = readField(data, 'place', 'place', 200);
  } else {
    const sum = readRaw(data, 'sum');
    if (sum !== '') {
      const num = Number(sum);
      if (!/^\d+$/.test(sum) || num < 500 || num > 100000 || (num - 500) % 100 !== 0) {
        throw new ValidationError('Укажите сумму сертификата от 500 до 100 000 ₽ (шаг 100 ₽).', 'sum');
      }
    }
    result.sum = sum;
  }

  return result;
}