// Проверки валидации: границы, даты (Europe/Saratov строками), чужие поля,
// honeypot, взаимоисключение phone/email. Тексты — каталог ошибок API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ValidationError, validatePayload, normalizePhone, isEmail, readField } from '../validate.js';

// 2026-11-29T12:00Z = 2026-11-29 16:00 в Europe/Saratov (UTC+4).
const NOW = new Date('2026-11-29T12:00:00Z');
const validate = (data) => validatePayload(data, { now: NOW });

const booking = () => ({
  formType: 'booking',
  _honey: '',
  name: 'Анна',
  contact: 'Телефон',
  phone: '+7 (908) 540-38-88',
  workshop: 'Гончарный круг',
  people: '2',
  date: '2026-12-05T12:00',
  comment: 'Хотим впервые',
  personalDataConsent: 'Да',
});

function expect422(data, field, message) {
  assert.throws(
    () => validate(data),
    (err) => err instanceof ValidationError && err.status === 422 && err.field === field && err.message === message,
  );
}

test('валидный booking нормализуется, лишних ключей нет', () => {
  const result = validate(booking());
  assert.deepEqual(Object.keys(result).sort(), [
    'comment', 'contact', 'date', 'email', 'formType', 'name',
    'people', 'personalDataConsent', 'phone', 'workshop',
  ]);
  assert.equal(result.phone, '+7 (908) 540-38-88');
  assert.equal(result.email, '');
  assert.equal(result.personalDataConsent, 'Да');
});

test('honeypot: непустая строка → {honeypot:true} до всех проверок', () => {
  assert.deepEqual(validate({ _honey: 'bot' }), { honeypot: true });
  assert.deepEqual(validate({ ...booking(), _honey: 'bot', name: '' }), { honeypot: true });
});

test('honeypot: пробелы и не-строка не считаются заполнением', () => {
  const result = validate({ ...booking(), _honey: '   ' });
  assert.equal(result.honeypot, undefined);
  const numeric = validate({ ...booking(), _honey: 123 });
  assert.equal(numeric.honeypot, undefined);
});

test('formType и согласие', () => {
  expect422({ ...booking(), formType: 'question' }, 'formType', 'Выберите тип заявки.');
  expect422({ ...booking(), formType: '' }, 'formType', 'Выберите тип заявки.');
  expect422({ ...booking(), personalDataConsent: 'нет' }, 'personalDataConsent', 'Необходимо согласие на обработку персональных данных.');
  expect422({ ...booking(), personalDataConsent: undefined }, 'personalDataConsent', 'Необходимо согласие на обработку персональных данных.');
});

test('name: обязательное, 80 символов, без молчаливого обрезания', () => {
  expect422({ ...booking(), name: '  ' }, 'name', 'Укажите имя.');
  expect422({ ...booking(), name: 'я'.repeat(81) }, 'name', 'Поле «Имя» слишком длинное.');
  assert.equal(validate({ ...booking(), name: 'я'.repeat(80) }).name.length, 80);
});

test('contact: пусто → Телефон, неизвестное → 422', () => {
  assert.equal(validate({ ...booking(), contact: '' }).contact, 'Телефон');
  assert.equal(validate({ ...booking(), contact: undefined }).contact, 'Телефон');
  expect422({ ...booking(), contact: 'WhatsApp' }, 'contact', 'Выберите способ связи.');
  for (const contact of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    expect422({ ...booking(), contact }, 'contact', 'Выберите способ связи.');
  }
});

test('phone: обязательность, 10–15 цифр, длина 25', () => {
  expect422({ ...booking(), phone: '' }, 'phone', 'Укажите телефон.');
  expect422({ ...booking(), phone: '123456789' }, 'phone', 'Укажите корректный номер телефона.');
  expect422({ ...booking(), phone: '1234567890123456' }, 'phone', 'Укажите корректный номер телефона.');
  expect422({ ...booking(), phone: 'call me 9085403888' }, 'phone', 'Укажите корректный номер телефона.');
  expect422({ ...booking(), phone: 9085403888 }, 'phone', 'Укажите корректный номер телефона.');
  expect422({ ...booking(), phone: -9085403888 }, 'phone', 'Укажите корректный номер телефона.');
  expect422({ ...booking(), phone: '+7 (908) 540-38-88 доб. 12345' }, 'phone', 'Поле «Телефон» слишком длинное.');
  assert.equal(validate({ ...booking(), phone: '9085403888' }).phone, '9085403888');
  assert.equal(validate({ ...booking(), phone: '4915112345678' }).phone, '4915112345678');
});

test('phone: нормализация 8/7 → +7 (XXX) XXX-XX-XX', () => {
  assert.equal(normalizePhone('89085403888'), '+7 (908) 540-38-88');
  assert.equal(normalizePhone('79085403888'), '+7 (908) 540-38-88');
  assert.equal(normalizePhone('+7 (908) 540-38-88'), '+7 (908) 540-38-88');
  assert.equal(validate({ ...booking(), phone: '8 (908) 540-38-88' }).phone, '+7 (908) 540-38-88');
});

test('email: обязателен при E-mail, валидный, ≤254', () => {
  const base = { ...booking(), contact: 'E-mail', phone: undefined };
  expect422({ ...base, email: '' }, 'email', 'Укажите адрес электронной почты.');
  expect422({ ...base, email: 'bad@@example' }, 'email', 'Укажите корректный адрес электронной почты.');
  const local = 'a'.repeat(64);
  const domain254 = `${'b'.repeat(61)}.${'c'.repeat(61)}.${'d'.repeat(61)}.eee`; // 64+1+189=254
  assert.equal(`${local}@${domain254}`.length, 254);
  assert.equal(validate({ ...base, email: `${local}@${domain254}` }).email, `${local}@${domain254}`);
  expect422({ ...base, email: `${local}@${domain254}x` }, 'email', 'Поле «E-mail» слишком длинное.');
  assert.equal(validate({ ...base, email: 'anna@example.org' }).email, 'anna@example.org');
});

test('каналы взаимоисключающие: неактивное поле не читается', () => {
  const byEmail = validate({ ...booking(), contact: 'E-mail', email: 'anna@example.org', phone: 'мусор' });
  assert.equal(byEmail.phone, '');
  assert.equal(byEmail.email, 'anna@example.org');
  const byEmailNumeric = validate({ ...booking(), contact: 'E-mail', email: 'anna@example.org', phone: 9085403888 });
  assert.equal(byEmailNumeric.phone, '');
  assert.equal(byEmailNumeric.email, 'anna@example.org');
  const byPhone = validate({ ...booking(), email: 'мусор' });
  assert.equal(byPhone.email, '');
  assert.equal(byPhone.phone, '+7 (908) 540-38-88');
});

test('isEmail', () => {
  assert.equal(isEmail('anna@example.org'), true);
  assert.equal(isEmail('a@b'), true);
  assert.equal(isEmail('bad@@x'), false);
  assert.equal(isEmail('no-at-sign'), false);
  assert.equal(isEmail(''), false);
});

test('people: только booking, целое 1–50, пусто → 1', () => {
  expect422({ ...booking(), people: '0' }, 'people', 'Укажите количество участников от 1 до 50.');
  expect422({ ...booking(), people: '-1' }, 'people', 'Укажите количество участников от 1 до 50.');
  expect422({ ...booking(), people: '51' }, 'people', 'Укажите количество участников от 1 до 50.');
  expect422({ ...booking(), people: 'abc' }, 'people', 'Укажите количество участников от 1 до 50.');
  expect422({ ...booking(), people: '2.5' }, 'people', 'Укажите количество участников от 1 до 50.');
  assert.equal(validate({ ...booking(), people: '1' }).people, '1');
  assert.equal(validate({ ...booking(), people: '50' }).people, '50');
  assert.equal(validate({ ...booking(), people: '' }).people, '1');
});

test('date: формат, календарь, слоты 11–18/00–30, не в прошлом', () => {
  const bad = 'Укажите корректную дату и время.';
  const past = 'Дата и время не могут быть в прошлом.';
  expect422({ ...booking(), date: '2026-12-05 12:00' }, 'date', bad);
  expect422({ ...booking(), date: '2026-02-30T12:00' }, 'date', bad);
  expect422({ ...booking(), date: '2026-13-01T12:00' }, 'date', bad);
  expect422({ ...booking(), date: '2026-12-05T24:00' }, 'date', bad);
  expect422({ ...booking(), date: '2026-12-05T12:60' }, 'date', bad);
  expect422({ ...booking(), date: '2026-12-05T10:30' }, 'date', bad);
  expect422({ ...booking(), date: '2026-12-05T12:15' }, 'date', bad);
  expect422({ ...booking(), date: '2026-12-05T18:31' }, 'date', bad);
  expect422({ ...booking(), date: '2026-12-05T19:00' }, 'date', bad);
  expect422({ ...booking(), date: '2026-11-29T15:30' }, 'date', past);
  assert.equal(validate({ ...booking(), date: '2026-11-29T16:00' }).date, '2026-11-29T16:00');
  assert.equal(validate({ ...booking(), date: '2026-12-05T11:00' }).date, '2026-12-05T11:00');
  assert.equal(validate({ ...booking(), date: '2026-12-05T18:30' }).date, '2026-12-05T18:30');
  assert.equal(validate({ ...booking(), date: '' }).date, '');
});

test('event: format обязателен, пять значений', () => {
  const event = {
    formType: 'event', name: 'Анна', contact: 'Телефон', phone: '89085403888',
    personalDataConsent: 'Да', format: 'Корпоратив',
  };
  for (const format of ['Детский день рождения', 'День рождения для взрослых', 'Девичник / встреча', 'Корпоратив', 'Выездной мастер-класс']) {
    assert.equal(validate({ ...event, format }).format, format);
  }
  expect422({ ...event, format: '' }, 'format', 'Выберите формат мероприятия.');
  expect422({ ...event, format: 'Свадьба' }, 'format', 'Выберите формат мероприятия.');
});

test('event: guests 2–100, eventDate не раньше сегодня, place ≤200', () => {
  const event = {
    formType: 'event', name: 'Анна', phone: '89085403888',
    personalDataConsent: 'Да', format: 'Корпоратив',
  };
  expect422({ ...event, guests: '1' }, 'guests', 'Укажите количество гостей от 2 до 100.');
  expect422({ ...event, guests: '101' }, 'guests', 'Укажите количество гостей от 2 до 100.');
  assert.equal(validate({ ...event, guests: '2' }).guests, '2');
  assert.equal(validate({ ...event, guests: '100' }).guests, '100');
  expect422({ ...event, eventDate: '2026-11-28' }, 'eventDate', 'Дата не может быть в прошлом.');
  expect422({ ...event, eventDate: '2026-02-30' }, 'eventDate', 'Укажите корректную дату.');
  assert.equal(validate({ ...event, eventDate: '2026-11-29' }).eventDate, '2026-11-29');
  expect422({ ...event, place: 'я'.repeat(201) }, 'place', 'Поле «Место проведения» слишком длинное.');
});

test('certificate: sum 500–100000, шаг 100', () => {
  const cert = { formType: 'certificate', name: 'Анна', phone: '89085403888', personalDataConsent: 'Да' };
  const msg = 'Укажите сумму сертификата от 500 до 100 000 ₽ (шаг 100 ₽).';
  expect422({ ...cert, sum: '499' }, 'sum', msg);
  expect422({ ...cert, sum: '100001' }, 'sum', msg);
  expect422({ ...cert, sum: '550' }, 'sum', msg);
  expect422({ ...cert, sum: 'abc' }, 'sum', msg);
  assert.equal(validate({ ...cert, sum: '500' }).sum, '500');
  assert.equal(validate({ ...cert, sum: '100000' }).sum, '100000');
  assert.equal(validate({ ...cert, sum: '600' }).sum, '600');
  assert.equal(validate({ ...cert, sum: '' }).sum, '');
});

test('чужие поля режима не читаются и не попадают в результат', () => {
  const dirtyBooking = {
    ...booking(),
    format: 'мусор', guests: '999', eventDate: '1999-01-01', place: 'x'.repeat(300), sum: '1',
  };
  const result = validate(dirtyBooking);
  for (const key of ['format', 'guests', 'eventDate', 'place', 'sum']) {
    assert.equal(key in result, false);
  }
  const dirtyEvent = {
    formType: 'event', name: 'Анна', phone: '89085403888', personalDataConsent: 'Да',
    format: 'Корпоратив', workshop: 'x'.repeat(300), people: '999', date: '1999-01-01T00:00', sum: '1',
  };
  const event = validate(dirtyEvent);
  for (const key of ['workshop', 'people', 'date', 'sum']) {
    assert.equal(key in event, false);
  }
});

test('служебные service/resource-ключи старой формы игнорируются', () => {
  const result = validate({
    ...booking(),
    serviceId: 'x'.repeat(300),
    service_id: 'vaza',
    serviceSlug: 'vaza',
    service: 'x'.repeat(300),
    resourceId: 'x'.repeat(300),
    resource_id: 'resource',
    resourceSlug: 'resource',
    resource: 'x'.repeat(300),
  });
  assert.equal(result.formType, 'booking');
  assert.equal(result.workshop, 'Гончарный круг');
  assert.equal('serviceId' in result, false);
});

test('format > 60 сохраняет прежний fallback-текст старого адаптера', () => {
  const event = {
    formType: 'event', name: 'Анна', phone: '89085403888',
    personalDataConsent: 'Да', format: 'x'.repeat(61),
  };
  expect422(event, 'format', 'Поле «format» слишком длинное.');
});

test('workshop: пусто допустимо, ≤120', () => {
  assert.equal(validate({ ...booking(), workshop: '' }).workshop, '');
  expect422({ ...booking(), workshop: 'я'.repeat(121) }, 'workshop', 'Поле «Мастер-класс» слишком длинное.');
});

test('comment: multiline, переносы сохраняются, управляющие удаляются', () => {
  const result = validate({ ...booking(), comment: 'строка1\nстрока2\tтаб\u0000' });
  assert.equal(result.comment, 'строка1\nстрока2 таб');
  expect422({ ...booking(), comment: 'я'.repeat(1501) }, 'comment', 'Поле «Комментарий» слишком длинное.');
});

test('однострочные поля: переносы и табы → пробел', () => {
  assert.equal(validate({ ...booking(), name: 'Анна\nИвановна\t' }).name, 'Анна Ивановна');
});

test('даты сравниваются строками в Saratov, не в TZ сервера', () => {
  // 21:30Z = 01:30 следующих суток в Saratov.
  const lateNow = new Date('2026-11-29T21:30:00Z');
  const at = (data) => validatePayload(data, { now: lateNow });
  assert.throws(
    () => at({ ...booking(), date: '2026-11-29T11:00' }),
    (err) => err.field === 'date' && err.message === 'Дата и время не могут быть в прошлом.',
  );
  assert.equal(at({ ...booking(), date: '2026-11-30T11:00' }).date, '2026-11-30T11:00');
  assert.throws(
    () => at({
      formType: 'event', name: 'Анна', phone: '89085403888', personalDataConsent: 'Да',
      format: 'Корпоратив', eventDate: '2026-11-29',
    }),
    (err) => err.field === 'eventDate',
  );
});

test('readField: типы, trim, длина в кодпоинтах', () => {
  assert.equal(readField({ x: 5 }, 'x', 'name', 80), '5');
  assert.equal(readField({ x: null }, 'x', 'name', 80), '');
  assert.equal(readField({ x: undefined }, 'x', 'name', 80), '');
  assert.equal(readField({ x: {} }, 'x', 'name', 80), '');
  assert.equal(readField({ x: [] }, 'x', 'name', 80), '');
  assert.equal(readField({ x: Infinity }, 'x', 'name', 80), '');
  assert.equal(readField({ x: '  текст  ' }, 'x', 'name', 80), 'текст');
  assert.equal(readField({ x: 'a\r\nb\rc' }, 'x', 'comment', 80, { multiline: true }), 'a\nb\nc');
  assert.throws(() => readField({ x: 'я'.repeat(81) }, 'x', 'name', 80), ValidationError);
});

test('границы длины: phone 25/26, comment 1500/1501, place 200/201, workshop 120/121', () => {
  const phone25 = '+7  (908) 540-38-88 -- --'; // 25 символов, 11 цифр
  assert.equal(phone25.length, 25);
  assert.equal(validate({ ...booking(), phone: phone25 }).phone, '+7 (908) 540-38-88');
  expect422({ ...booking(), phone: `${phone25}-` }, 'phone', 'Поле «Телефон» слишком длинное.');
  assert.equal(validate({ ...booking(), comment: 'я'.repeat(1500) }).comment.length, 1500);
  const event = {
    formType: 'event', name: 'Анна', phone: '89085403888', personalDataConsent: 'Да', format: 'Корпоратив',
  };
  assert.equal(validate({ ...event, place: 'я'.repeat(200) }).place.length, 200);
  assert.equal(validate({ ...booking(), workshop: 'я'.repeat(120) }).workshop.length, 120);
});

test('границы цифр телефона: 9/10/11/15/16', () => {
  expect422({ ...booking(), phone: '123456789' }, 'phone', 'Укажите корректный номер телефона.');
  assert.equal(validate({ ...booking(), phone: '1234567890' }).phone, '1234567890');
  assert.equal(validate({ ...booking(), phone: '89085403888' }).phone, '+7 (908) 540-38-88');
  assert.equal(validate({ ...booking(), phone: '123456789012345' }).phone, '123456789012345');
  expect422({ ...booking(), phone: '1234567890123456' }, 'phone', 'Укажите корректный номер телефона.');
});

test('границы sum: 100/500/550/2000/100000/100001', () => {
  const cert = { formType: 'certificate', name: 'Анна', phone: '89085403888', personalDataConsent: 'Да' };
  const msg = 'Укажите сумму сертификата от 500 до 100 000 ₽ (шаг 100 ₽).';
  expect422({ ...cert, sum: '100' }, 'sum', msg);
  assert.equal(validate({ ...cert, sum: '500' }).sum, '500');
  expect422({ ...cert, sum: '550' }, 'sum', msg);
  assert.equal(validate({ ...cert, sum: '2000' }).sum, '2000');
  assert.equal(validate({ ...cert, sum: '100000' }).sum, '100000');
  expect422({ ...cert, sum: '100001' }, 'sum', msg);
});

test('contact: все четыре варианта принимаются', () => {
  for (const contact of ['Телефон', 'Telegram', 'MAX']) {
    assert.equal(validate({ ...booking(), contact }).contact, contact);
  }
  assert.equal(validate({ ...booking(), contact: 'E-mail', email: 'a@b.c' }).contact, 'E-mail');
});

test('eventDate: завтра допустимо, вчера — нет', () => {
  const event = {
    formType: 'event', name: 'Анна', phone: '89085403888', personalDataConsent: 'Да', format: 'Корпоратив',
  };
  assert.equal(validate({ ...event, eventDate: '2026-11-30' }).eventDate, '2026-11-30');
  expect422({ ...event, eventDate: '2026-11-28' }, 'eventDate', 'Дата не может быть в прошлом.');
});

test('readField: emoji считаются кодпоинтами, не байтами', () => {
  assert.equal(readField({ x: '😀'.repeat(80) }, 'x', 'name', 80), '😀'.repeat(80));
  assert.throws(() => readField({ x: '😀'.repeat(81) }, 'x', 'name', 80), ValidationError);
});