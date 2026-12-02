// Unit-проверки контракта заявки: границы, тексты docs/backend.md, коды
// ошибок, нормализация, режимы, honeypot и Europe/Saratov.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import {
  CURRENT_CONSENT_VERSION,
  REQUEST_ERROR,
  RequestContractError,
  isEmail,
  normalizePhone,
  normalizeRequest,
  readField,
  resolveServiceReference,
} from '../../src/domain/request-contract.js';

// 2026-11-29T12:00Z = 2026-11-29 16:00 в Europe/Saratov (UTC+4).
const NOW = new Date('2026-11-29T12:00:00Z');
const normalize = (data, options = {}) =>
  normalizeRequest(data, { now: NOW, consentVersion: CURRENT_CONSENT_VERSION, ...options });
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
const event = () => ({
  formType: 'event',
  name: 'Анна',
  contact: 'Телефон',
  phone: '89085403888',
  personalDataConsent: 'Да',
  format: 'Корпоратив',
});
const certificate = () => ({
  formType: 'certificate',
  name: 'Анна',
  phone: '89085403888',
  personalDataConsent: 'Да',
});

function expectError(data, { code, field, message }, options = {}) {
  const result = normalize(data, options);
  assert.equal(result.ok, false, `ожидалась ошибка ${code}`);
  assert.equal(result.code, code);
  assert.equal(result.field, field);
  assert.equal(result.message, message);
}

test('booking: структурированное значение, payload — сырой снимок формы', () => {
  const result = normalize({ ...booking(), name: '  Анна  ' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, {
    source: 'site',
    formType: 'booking',
    clientName: 'Анна',
    contactType: 'phone',
    contactValue: '+7 (908) 540-38-88',
    comment: 'Хотим впервые',
    consentVersion: CURRENT_CONSENT_VERSION,
    serviceId: null,
    serviceSlug: null,
    serviceRef: 'Гончарный круг',
    desiredStartAt: '2026-12-05T08:00:00.000Z',
    people: 2,
    address: null,
    priceSnapshot: null,
    resourceRef: null,
    fields: { workshop: 'Гончарный круг', date: '2026-12-05T12:00' },
    payload: {
      formType: 'booking',
      name: '  Анна  ',
      contact: 'Телефон',
      phone: '+7 (908) 540-38-88',
      workshop: 'Гончарный круг',
      people: '2',
      date: '2026-12-05T12:00',
      comment: 'Хотим впервые',
      personalDataConsent: 'Да',
    },
  });
});

test('event и certificate: структурные поля и дата/время в Europe/Saratov', () => {
  const eventResult = normalize({
    ...event(),
    guests: '10',
    eventDate: '2026-12-05',
    place: 'Кафе «Уют»',
  });
  assert.equal(eventResult.ok, true);
  assert.equal(eventResult.value.people, 10);
  assert.equal(eventResult.value.address, 'Кафе «Уют»');
  // Дата без времени не превращается в выдуманный старт в 00:00.
  assert.equal(eventResult.value.desiredStartAt, null);
  assert.deepEqual(eventResult.value.fields, {
    format: 'Корпоратив',
    guests: '10',
    eventDate: '2026-12-05',
    place: 'Кафе «Уют»',
  });
  assert.equal(eventResult.value.priceSnapshot, null);

  const certResult = normalize({ ...certificate(), sum: '5000' });
  assert.equal(certResult.ok, true);
  assert.equal(certResult.value.people, 1);
  assert.equal(certResult.value.priceSnapshot, '5000');
  assert.equal(certResult.value.desiredStartAt, null);
  assert.deepEqual(certResult.value.fields, { sum: '5000' });
});

test('honeypot проверяется до остальных ошибок и не даёт значения', () => {
  assert.deepEqual(normalize({ _honey: 'bot' }), {
    ok: false,
    code: REQUEST_ERROR.HONEYPOT,
    field: null,
    message: null,
  });
  assert.equal(normalize({ ...booking(), _honey: 'bot', name: '' }).code, REQUEST_ERROR.HONEYPOT);
  // Пробелы и не-строка не считаются заполнением: дальше идёт обычная валидация.
  assert.equal(normalize({ ...booking(), _honey: '   ' }).ok, true);
  assert.equal(normalize({ ...booking(), _honey: 123 }).ok, true);
});

test('коды и тексты ошибок совпадают с docs/backend.md', () => {
  const tooLongName = `Поле «Имя» слишком длинное.`;
  const tooLongPhone = `Поле «Телефон» слишком длинное.`;

  expectError({ ...booking(), formType: 'question' }, {
    code: REQUEST_ERROR.FORM_TYPE_INVALID,
    field: 'formType',
    message: 'Выберите тип заявки.',
  });
  expectError({ ...booking(), formType: '' }, {
    code: REQUEST_ERROR.FORM_TYPE_INVALID,
    field: 'formType',
    message: 'Выберите тип заявки.',
  });
  expectError({ ...booking(), personalDataConsent: 'нет' }, {
    code: REQUEST_ERROR.CONSENT_REQUIRED,
    field: 'personalDataConsent',
    message: 'Необходимо согласие на обработку персональных данных.',
  });
  expectError({ ...booking(), name: '  ' }, {
    code: REQUEST_ERROR.NAME_REQUIRED,
    field: 'name',
    message: 'Укажите имя.',
  });
  expectError({ ...booking(), name: 'я'.repeat(81) }, {
    code: REQUEST_ERROR.NAME_TOO_LONG,
    field: 'name',
    message: tooLongName,
  });
  expectError({ ...booking(), contact: 'WhatsApp' }, {
    code: REQUEST_ERROR.CONTACT_INVALID,
    field: 'contact',
    message: 'Выберите способ связи.',
  });
  expectError({ ...booking(), phone: '' }, {
    code: REQUEST_ERROR.PHONE_REQUIRED,
    field: 'phone',
    message: 'Укажите телефон.',
  });
  expectError({ ...booking(), phone: '123456789' }, {
    code: REQUEST_ERROR.PHONE_INVALID,
    field: 'phone',
    message: 'Укажите корректный номер телефона.',
  });
  expectError({ ...booking(), phone: '1234567890123456' }, {
    code: REQUEST_ERROR.PHONE_INVALID,
    field: 'phone',
    message: 'Укажите корректный номер телефона.',
  });
  expectError({ ...booking(), phone: 'call me 9085403888' }, {
    code: REQUEST_ERROR.PHONE_INVALID,
    field: 'phone',
    message: 'Укажите корректный номер телефона.',
  });
  expectError({ ...booking(), phone: 9085403888 }, {
    code: REQUEST_ERROR.PHONE_INVALID,
    field: 'phone',
    message: 'Укажите корректный номер телефона.',
  });
  expectError({ ...booking(), phone: 9085403888.5 }, {
    code: REQUEST_ERROR.PHONE_INVALID,
    field: 'phone',
    message: 'Укажите корректный номер телефона.',
  });
  expectError({ ...booking(), phone: '+7 (908) 540-38-88 доб. 12345' }, {
    code: REQUEST_ERROR.PHONE_TOO_LONG,
    field: 'phone',
    message: tooLongPhone,
  });

  const byEmail = { ...booking(), contact: 'E-mail', phone: undefined };
  expectError({ ...byEmail, email: '' }, {
    code: REQUEST_ERROR.EMAIL_REQUIRED,
    field: 'email',
    message: 'Укажите адрес электронной почты.',
  });
  expectError({ ...byEmail, email: 'bad@@example' }, {
    code: REQUEST_ERROR.EMAIL_INVALID,
    field: 'email',
    message: 'Укажите корректный адрес электронной почты.',
  });
  const local = 'a'.repeat(64);
  const domain254 = `${'b'.repeat(61)}.${'c'.repeat(61)}.${'d'.repeat(61)}.eee`;
  expectError({ ...byEmail, email: `${local}@${domain254}x` }, {
    code: REQUEST_ERROR.EMAIL_TOO_LONG,
    field: 'email',
    message: 'Поле «E-mail» слишком длинное.',
  });

  expectError({ ...booking(), workshop: 'я'.repeat(121) }, {
    code: REQUEST_ERROR.WORKSHOP_TOO_LONG,
    field: 'workshop',
    message: 'Поле «Мастер-класс» слишком длинное.',
  });
  expectError({ ...booking(), comment: 'я'.repeat(1501) }, {
    code: REQUEST_ERROR.COMMENT_TOO_LONG,
    field: 'comment',
    message: 'Поле «Комментарий» слишком длинное.',
  });
});

test('коды режимов: people, format, guests, eventDate, place, sum', () => {
  for (const people of ['0', '-1', '51', 'abc', '2.5']) {
    expectError({ ...booking(), people }, {
      code: REQUEST_ERROR.PEOPLE_INVALID,
      field: 'people',
      message: 'Укажите количество участников от 1 до 50.',
    });
  }
  for (const format of ['', 'Свадьба']) {
    expectError({ ...event(), format }, {
      code: REQUEST_ERROR.FORMAT_INVALID,
      field: 'format',
      message: 'Выберите формат мероприятия.',
    });
  }
  expectError({ ...event(), format: 'x'.repeat(61) }, {
    code: REQUEST_ERROR.FORMAT_TOO_LONG,
    field: 'format',
    message: 'Поле «format» слишком длинное.',
  });
  for (const guests of ['1', '101', 'abc']) {
    expectError({ ...event(), guests }, {
      code: REQUEST_ERROR.GUESTS_INVALID,
      field: 'guests',
      message: 'Укажите количество гостей от 2 до 100.',
    });
  }
  expectError({ ...event(), eventDate: '2026-02-30' }, {
    code: REQUEST_ERROR.EVENT_DATE_INVALID,
    field: 'eventDate',
    message: 'Укажите корректную дату.',
  });
  expectError({ ...event(), eventDate: '2026-11-28' }, {
    code: REQUEST_ERROR.EVENT_DATE_PAST,
    field: 'eventDate',
    message: 'Дата не может быть в прошлом.',
  });
  expectError({ ...event(), place: 'я'.repeat(201) }, {
    code: REQUEST_ERROR.PLACE_TOO_LONG,
    field: 'place',
    message: 'Поле «Место проведения» слишком длинное.',
  });
  for (const sum of ['499', '100001', '550', 'abc']) {
    expectError({ ...certificate(), sum }, {
      code: REQUEST_ERROR.SUM_INVALID,
      field: 'sum',
      message: 'Укажите сумму сертификата от 500 до 100 000 ₽ (шаг 100 ₽).',
    });
  }
});

test('date: формат, календарь, окно 11:00–18:30, шаг 30 минут, прошлое', () => {
  const invalid = {
    code: REQUEST_ERROR.DATE_INVALID,
    field: 'date',
    message: 'Укажите корректную дату и время.',
  };
  for (const date of [
    '2026-12-05 12:00', '2026-02-30T12:00', '2026-13-01T12:00',
    '2026-12-05T24:00', '2026-12-05T12:60', '2026-12-05T10:30',
    '2026-12-05T12:15', '2026-12-05T18:31', '2026-12-05T19:00',
  ]) {
    expectError({ ...booking(), date }, invalid);
  }
  expectError({ ...booking(), date: '2026-11-29T15:30' }, {
    code: REQUEST_ERROR.DATE_PAST,
    field: 'date',
    message: 'Дата и время не могут быть в прошлом.',
  });

  assert.equal(normalize({ ...booking(), date: '2026-11-29T16:00' }).value.fields.date, '2026-11-29T16:00');
  assert.equal(normalize({ ...booking(), date: '2026-12-05T11:00' }).value.fields.date, '2026-12-05T11:00');
  assert.equal(normalize({ ...booking(), date: '2026-12-05T18:30' }).value.fields.date, '2026-12-05T18:30');
  assert.equal(normalize({ ...booking(), date: '' }).value.desiredStartAt, null);
});

test('границы: name 80, phone 25 и 10–15 цифр, email 254, workshop 120, place 200, comment 1500', () => {
  assert.equal(normalize({ ...booking(), name: 'я'.repeat(80) }).value.clientName.length, 80);
  const phone25 = '+7  (908) 540-38-88 -- --';
  assert.equal(phone25.length, 25);
  assert.equal(normalize({ ...booking(), phone: phone25 }).value.contactValue, '+7 (908) 540-38-88');
  expectError({ ...booking(), phone: `${phone25}-` }, {
    code: REQUEST_ERROR.PHONE_TOO_LONG,
    field: 'phone',
    message: 'Поле «Телефон» слишком длинное.',
  });
  assert.equal(normalize({ ...booking(), phone: '1234567890' }).value.contactValue, '1234567890');
  assert.equal(normalize({ ...booking(), phone: '123456789012345' }).value.contactValue, '123456789012345');
  assert.equal(normalize({ ...booking(), phone: '+7.908.540.38.88' }).value.contactValue, '+7 (908) 540-38-88');
  assert.equal(
    normalize({ ...booking(), phone: '908\u00A0540\u00A03888' }).value.contactValue,
    '908 540 3888',
    'Unicode-пробелы нормализуются в один обычный',
  );
  const local = 'a'.repeat(64);
  const domain254 = `${'b'.repeat(61)}.${'c'.repeat(61)}.${'d'.repeat(61)}.eee`;
  assert.equal(
    normalize({ ...booking(), contact: 'E-mail', email: `${local}@${domain254}` }).value.contactValue,
    `${local}@${domain254}`,
  );
  assert.equal(normalize({ ...booking(), workshop: 'я'.repeat(120) }).value.fields.workshop.length, 120);
  assert.equal(normalize({ ...booking(), comment: 'я'.repeat(1500) }).value.comment.length, 1500);
  assert.equal(
    normalize({ ...event(), place: 'я'.repeat(200) }).value.address.length,
    200,
  );
  assert.equal(normalize({ ...event(), guests: '2' }).value.people, 2);
  assert.equal(normalize({ ...event(), guests: '100' }).value.people, 100);
  assert.equal(normalize({ ...certificate(), sum: '500' }).value.priceSnapshot, '500');
  assert.equal(normalize({ ...certificate(), sum: '100000' }).value.priceSnapshot, '100000');
  assert.equal(normalize({ ...certificate(), sum: '600' }).value.priceSnapshot, '600');
  assert.equal(normalize({ ...certificate(), sum: '' }).value.priceSnapshot, null);
});

test('eventDate = сегодня допустим, но desiredStartAt не выдумывает время', () => {
  const result = normalize({ ...event(), eventDate: '2026-11-29' });
  assert.equal(result.ok, true);
  assert.equal(result.value.fields.eventDate, '2026-11-29');
  assert.equal(result.value.desiredStartAt, null);
});

test('people пустое → 1; event без гостей и без даты остаётся лидом', () => {
  const result = normalize({ ...booking(), people: '' });
  assert.equal(result.value.people, 1);
  assert.equal(result.value.fields.date, '2026-12-05T12:00');

  const lead = normalize({ ...booking(), date: '', workshop: '' });
  assert.equal(lead.value.desiredStartAt, null);
  assert.equal(lead.value.fields.workshop, '');
  assert.equal(lead.value.serviceRef, null);

  const eventLead = normalize(event());
  assert.equal(eventLead.value.people, 1);
  assert.equal(eventLead.value.desiredStartAt, null);
  assert.equal(eventLead.value.address, null);
});

test('e-mail нормализуется в нижний регистр, неактивный телефон не читается', () => {
  const result = normalize({
    ...booking(),
    contact: 'E-mail',
    email: '  Anna@Example.ORG  ',
    phone: 'мусор',
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.contactType, 'email');
  assert.equal(result.value.contactValue, 'anna@example.org');
  assert.equal(result.value.payload.email, '  Anna@Example.ORG  ');
  assert.equal('phone' in result.value.payload, false);

  const byPhone = normalize({ ...booking(), email: 'мусор' });
  assert.equal(byPhone.value.contactType, 'phone');
  assert.equal(byPhone.value.payload.email, undefined);
});

test('поля неактивного режима не читаются и не попадают в payload/fields', () => {
  const dirtyBooking = normalize({
    ...booking(),
    format: 'мусор', guests: '999', eventDate: '1999-01-01', place: 'x'.repeat(300), sum: '1',
  });
  assert.equal(dirtyBooking.ok, true);
  for (const key of ['format', 'guests', 'eventDate', 'place', 'sum']) {
    assert.equal(key in dirtyBooking.value.fields, false);
    assert.equal(key in dirtyBooking.value.payload, false);
  }

  const dirtyEvent = normalize({
    ...event(),
    workshop: 'x'.repeat(300), people: '999', date: '1999-01-01T00:00', sum: '1',
  });
  assert.equal(dirtyEvent.ok, true);
  for (const key of ['workshop', 'people', 'date', 'sum']) {
    assert.equal(key in dirtyEvent.value.fields, false);
    assert.equal(key in dirtyEvent.value.payload, false);
  }

  const dirtyCertificate = normalize({
    ...certificate(), workshop: 'x'.repeat(300), date: '1999-01-01T00:00', format: 'мусор',
  });
  assert.equal(dirtyCertificate.ok, true);
  for (const key of ['workshop', 'date', 'format']) {
    assert.equal(key in dirtyCertificate.value.fields, false);
    assert.equal(key in dirtyCertificate.value.payload, false);
  }
});

test('contact: все четыре варианта; Telegram/MAX сохраняют нормализованный телефон', () => {
  for (const [label, type] of [
    ['Telegram', 'telegram'],
    ['MAX', 'max'],
    ['Телефон', 'phone'],
  ]) {
    const result = normalize({ ...booking(), contact: label });
    assert.equal(result.value.contactType, type);
    assert.equal(result.value.contactValue, '+7 (908) 540-38-88');
  }
  assert.equal(normalize({ ...booking(), contact: '' }).value.contactType, 'phone');
});

test('contact: prototype-chain значения не проходят белый список', () => {
  for (const contact of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    expectError({ ...booking(), contact }, {
      code: REQUEST_ERROR.CONTACT_INVALID,
      field: 'contact',
      message: 'Выберите способ связи.',
    });
  }
});

test('версия согласия обязательна и задаётся сервером', () => {
  const missingOption = normalizeRequest(booking(), { now: NOW });
  assert.deepEqual(missingOption, {
    ok: false,
    code: REQUEST_ERROR.CONSENT_VERSION_REQUIRED,
    field: 'consentVersion',
    message: 'Не указана версия согласия.',
  });

  // Клиент не может подсунуть версию через форму: её выбирает сервер.
  const fromField = normalizeRequest({ ...booking(), consentVersion: '2026-12-02' }, { now: NOW });
  assert.equal(fromField.ok, false);
  assert.equal(fromField.code, REQUEST_ERROR.CONSENT_VERSION_REQUIRED);

  const optionWins = normalizeRequest(
    { ...booking(), consentVersion: 'старая' },
    { now: NOW, consentVersion: '2026-12-02' },
  );
  assert.equal(optionWins.value.consentVersion, '2026-12-02');
});

test('source: только site/admin', () => {
  assert.equal(normalize(booking(), { source: 'admin' }).value.source, 'admin');
  expectError(booking(), {
    code: REQUEST_ERROR.SOURCE_INVALID,
    field: 'source',
    message: 'Некорректный источник заявки.',
  }, { source: 'bot' });
});

test('payload безопасен для JSONB: control-characters и плохие суррогаты удаляются', () => {
  const result = normalize({
    ...booking(),
    name: 'A\u0000B',
    comment: 'x\u0000y',
    workshop: 'Ваза\u0000',
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.clientName, 'AB');
  assert.equal(result.value.comment, 'xy');
  assert.equal(result.value.fields.workshop, 'Ваза');
  assert.equal(result.value.payload.name, 'AB');
  assert.equal(result.value.payload.comment, 'xy');
  assert.equal(result.value.payload.workshop, 'Ваза');
  assert.equal(JSON.stringify(result.value.payload).includes('\\u0000'), false);

  const surrogate = normalize({ ...booking(), name: 'A\uD800B', comment: 'x\uDC00y' });
  assert.equal(surrogate.ok, true);
  assert.equal(surrogate.value.clientName, 'A\uFFFDB');
  assert.equal(surrogate.value.comment, 'x\uFFFDy');
  assert.equal(surrogate.value.payload.name, 'A\uFFFDB');
  assert.equal(surrogate.value.payload.comment, 'x\uFFFDy');

  // null/boolean в форму не попадают как «сырые» значения.
  const weird = normalize({ ...booking(), people: true, workshop: null });
  assert.equal(weird.ok, true);
  assert.equal(weird.value.people, 1);
  assert.equal('people' in weird.value.payload, false);
  assert.equal('workshop' in weird.value.payload, false);
});

test('служебные ссылки очищаются, ограничены и не роняют контракт при services=null', () => {
  const withResource = normalize({
    ...booking(),
    workshop: '',
    serviceId: 'vaza',
    resourceId: '11111111-1111-1111-1111-111111111111',
  }, { services: null });
  assert.equal(withResource.ok, true);
  assert.equal(withResource.value.serviceRef, 'vaza');
  assert.equal(withResource.value.serviceId, null);
  assert.equal(withResource.value.resourceRef, '11111111-1111-1111-1111-111111111111');

  expectError({ ...booking(), workshop: '', serviceSlug: 'x'.repeat(256) }, {
    code: REQUEST_ERROR.REFERENCE_INVALID,
    field: 'serviceSlug',
    message: 'Некорректная ссылка на услугу или ресурс.',
  });
  expectError({ ...booking(), resourceId: 'x'.repeat(256) }, {
    code: REQUEST_ERROR.REFERENCE_INVALID,
    field: 'resourceId',
    message: 'Некорректная ссылка на услугу или ресурс.',
  });

  // Валидируются все алиасы, а NUL-only первый не скрывает следующий.
  expectError({ ...booking(), workshop: '', serviceId: 'vaza', service: 'x'.repeat(300) }, {
    code: REQUEST_ERROR.REFERENCE_INVALID,
    field: 'service',
    message: 'Некорректная ссылка на услугу или ресурс.',
  });
  expectError({
    ...booking(),
    workshop: '',
    serviceId: '\u0000',
    serviceSlug: 'off',
  }, {
    code: REQUEST_ERROR.SERVICE_UNAVAILABLE,
    field: 'serviceId',
    message: 'Услуга недоступна.',
  }, { services: [{ id: '3', slug: 'off', title: 'Отключена', active: false }] });
});

test('service_id резолвится по id/slug/названию и не угадывает неоднозначность', () => {
  const services = [
    { id: '11111111-1111-1111-1111-111111111111', slug: 'goncharnyy-krug', title: 'Гончарный круг', active: true },
    { id: '22222222-2222-2222-2222-222222222222', slug: 'vaza', title: 'Ваза', active: true },
    { id: '33333333-3333-3333-3333-333333333333', slug: 'off', title: 'Отключена', active: false },
  ];

  assert.equal(
    normalize(booking(), { services }).value.serviceId,
    '11111111-1111-1111-1111-111111111111',
  );
  assert.equal(
    normalize({ ...booking(), workshop: '', serviceSlug: 'vaza' }, { services }).value.serviceId,
    '22222222-2222-2222-2222-222222222222',
  );
  assert.equal(
    normalize(
      { ...booking(), workshop: '', serviceId: '11111111-1111-1111-1111-111111111111' },
      { services },
    ).value.serviceSlug,
    'goncharnyy-krug',
  );
  assert.equal(
    normalize({ ...booking(), workshop: 'Неизвестный' }, { services }).value.serviceId,
    null,
  );
  assert.equal(
    resolveServiceReference('Ваза', [...services, { id: '4', slug: 'vaza-2', title: 'Ваза', active: true }]),
    null,
  );

  expectError({ ...booking(), workshop: '', serviceSlug: 'off' }, {
    code: REQUEST_ERROR.SERVICE_UNAVAILABLE,
    field: 'serviceId',
    message: 'Услуга недоступна.',
  }, { services });
});

test('Europe/Saratov: результат не зависит от TZ процесса', () => {
  const href = new URL('../../src/domain/request-contract.js', import.meta.url).href;
  const script = `
    const { normalizeRequest, CURRENT_CONSENT_VERSION } = await import(${JSON.stringify(href)});
    const result = normalizeRequest({
      formType: 'booking', name: 'Анна', contact: 'Телефон',
      phone: '89085403888', workshop: 'Ваза', people: '1',
      date: '2026-12-05T18:30', personalDataConsent: 'Да',
    }, { now: new Date('2026-11-29T12:00:00Z'), consentVersion: CURRENT_CONSENT_VERSION });
    process.stdout.write(result.value.desiredStartAt);
  `;

  const outputs = ['UTC', 'Europe/Saratov', 'America/New_York'].map((TZ) => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: { ...process.env, TZ },
    });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout;
  });

  assert.deepEqual(outputs, [
    '2026-12-05T14:30:00.000Z',
    '2026-12-05T14:30:00.000Z',
    '2026-12-05T14:30:00.000Z',
  ]);
});

test('даты сравниваются в Saratov, не в TZ сервера', () => {
  // 21:30Z = 01:30 следующих суток в Saratov.
  const lateNow = new Date('2026-11-29T21:30:00Z');
  const at = (data) => normalize(data, { now: lateNow });
  expectError({ ...booking(), date: '2026-11-29T11:00' }, {
    code: REQUEST_ERROR.DATE_PAST,
    field: 'date',
    message: 'Дата и время не могут быть в прошлом.',
  }, { now: lateNow });
  assert.equal(at({ ...booking(), date: '2026-11-30T11:00' }).value.fields.date, '2026-11-30T11:00');
  expectError({ ...event(), eventDate: '2026-11-29' }, {
    code: REQUEST_ERROR.EVENT_DATE_PAST,
    field: 'eventDate',
    message: 'Дата не может быть в прошлом.',
  }, { now: lateNow });
});

test('readField: типы, trim, кодпоинты и явная ошибка контракта', () => {
  assert.equal(readField({ x: 5 }, 'x', 'name', 80), '5');
  assert.equal(readField({ x: null }, 'x', 'name', 80), '');
  assert.equal(readField({ x: undefined }, 'x', 'name', 80), '');
  assert.equal(readField({ x: {} }, 'x', 'name', 80), '');
  assert.equal(readField({ x: [] }, 'x', 'name', 80), '');
  assert.equal(readField({ x: Infinity }, 'x', 'name', 80), '');
  assert.equal(readField({ x: '  текст  ' }, 'x', 'name', 80), 'текст');
  assert.equal(readField({ x: 'a\r\nb\rc' }, 'x', 'comment', 80, { multiline: true }), 'a\nb\nc');
  assert.equal(readField({ x: '😀'.repeat(80) }, 'x', 'name', 80), '😀'.repeat(80));

  assert.throws(
    () => readField({ x: '😀'.repeat(81) }, 'x', 'name', 80),
    (error) => error instanceof RequestContractError
      && error.code === REQUEST_ERROR.NAME_TOO_LONG
      && error.field === 'x',
  );
});

test('normalizePhone и isEmail', () => {
  assert.equal(normalizePhone('89085403888'), '+7 (908) 540-38-88');
  assert.equal(normalizePhone('79085403888'), '+7 (908) 540-38-88');
  assert.equal(normalizePhone('+7 (908) 540-38-88'), '+7 (908) 540-38-88');
  assert.equal(normalizePhone('9085403888'), '9085403888');
  assert.equal(isEmail('anna@example.org'), true);
  assert.equal(isEmail('a@b'), true);
  assert.equal(isEmail('bad@@x'), false);
  assert.equal(isEmail('no-at-sign'), false);
  assert.equal(isEmail(''), false);
});
