// Unit-проверки контракта поиска заявок (US-02/T-06): нормализация фильтров,
// лимиты/глубина, классификация контакта и DTO списка без ПДн.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { mapRequestListItem } from '../../src/db/mappers.js';
import {
  DEDUPE_HINT_POSSIBLE,
  REQUEST_SEARCH_ERROR,
  REQUEST_SEARCH_LIMITS,
  RequestSearchError,
  normalizeSearchQuery,
} from '../../src/domain/request-search.js';

function expectError(input, code, field = null) {
  assert.throws(
    () => normalizeSearchQuery(input),
    (error) => {
      assert.ok(error instanceof RequestSearchError);
      assert.equal(error.code, code);
      if (field !== null) assert.equal(error.field, field);
      return true;
    },
  );
}

test('пустой запрос: дефолтная страница, все фильтры null', () => {
  const query = normalizeSearchQuery({});
  assert.equal(query.limit, REQUEST_SEARCH_LIMITS.defaultLimit);
  assert.equal(query.offset, 0);
  for (const field of [
    'number', 'name', 'contact', 'statuses', 'formType', 'source',
    'createdFrom', 'createdTo', 'desiredFrom', 'desiredTo',
  ]) {
    assert.equal(query[field], null, field);
  }
  assert.deepEqual(normalizeSearchQuery(), query);
});

test('неизвестный фильтр отклоняется: опечатка не выдаёт лишние заявки', () => {
  expectError({ status: 'new' }, REQUEST_SEARCH_ERROR.QUERY_INVALID, 'status');
  expectError({ statuses: ['new'], limit: 10, hack: 1 }, REQUEST_SEARCH_ERROR.QUERY_INVALID, 'hack');
});

test('запрос должен быть объектом', () => {
  for (const input of [null, [], 'new', 42]) {
    expectError(input, REQUEST_SEARCH_ERROR.QUERY_INVALID);
  }
});

test('номер: цифры строкой или целое число, без UUID и дробей', () => {
  assert.equal(normalizeSearchQuery({ number: '42' }).number, '42');
  assert.equal(normalizeSearchQuery({ number: 42 }).number, '42');
  assert.equal(normalizeSearchQuery({ number: ' 42 ' }).number, '42');
  for (const number of ['', 'abc', '-1', '1.5', '1234567890123456789', 1.5, '11111111-1111-4111-8111-111111111111']) {
    expectError({ number }, REQUEST_SEARCH_ERROR.NUMBER_INVALID, 'number');
  }
});

test('имя: trim, непустое, не длиннее 80 символов', () => {
  assert.equal(normalizeSearchQuery({ name: '  Анна ' }).name, 'Анна');
  expectError({ name: '   ' }, REQUEST_SEARCH_ERROR.NAME_INVALID, 'name');
  expectError({ name: 'А'.repeat(81) }, REQUEST_SEARCH_ERROR.NAME_INVALID, 'name');
  expectError({ name: 42 }, REQUEST_SEARCH_ERROR.NAME_INVALID, 'name');
});

test('контакт: полный телефон нормализуется как при сохранении', () => {
  for (const contact of ['89085403888', '+7 (908) 540-38-88', '79085403888', '+79085403888']) {
    assert.deepEqual(normalizeSearchQuery({ contact }).contact, {
      value: '+7 (908) 540-38-88',
      match: 'exact',
    });
  }
});

test('контакт: e-mail в нижнем регистре, точное совпадение', () => {
  assert.deepEqual(normalizeSearchQuery({ contact: 'Anna@Example.COM' }).contact, {
    value: 'anna@example.com',
    match: 'exact',
  });
});

test('контакт: часть телефона или e-mail — подстрочный поиск', () => {
  assert.deepEqual(normalizeSearchQuery({ contact: '540-38' }).contact, {
    value: '540-38',
    match: 'partial',
  });
  assert.deepEqual(normalizeSearchQuery({ contact: '908' }).contact, {
    value: '908',
    match: 'partial',
  });
  assert.deepEqual(normalizeSearchQuery({ contact: 'anna@' }).contact, {
    value: 'anna@',
    match: 'partial',
  });
});

test('контакт: пробелы в частичном запросе схлопываются как при сохранении', () => {
  assert.deepEqual(normalizeSearchQuery({ contact: '540  38' }).contact, {
    value: '540 38',
    match: 'partial',
  });
  assert.deepEqual(normalizeSearchQuery({ contact: '540\u00A038' }).contact, {
    value: '540 38',
    match: 'partial',
  });
});

test('контакт: короткий и слишком длинный ввод отклоняется', () => {
  expectError({ contact: 'ab' }, REQUEST_SEARCH_ERROR.CONTACT_INVALID, 'contact');
  expectError({ contact: '  ' }, REQUEST_SEARCH_ERROR.CONTACT_INVALID, 'contact');
  expectError({ contact: 'a'.repeat(255) }, REQUEST_SEARCH_ERROR.CONTACT_INVALID, 'contact');
});

test('статусы: один, список, дедупликация; неизвестный статус — ошибка', () => {
  assert.deepEqual(normalizeSearchQuery({ statuses: 'new' }).statuses, ['new']);
  assert.deepEqual(
    normalizeSearchQuery({ statuses: ['new', 'conflict', 'new'] }).statuses,
    ['new', 'conflict'],
  );
  expectError({ statuses: [] }, REQUEST_SEARCH_ERROR.STATUS_INVALID, 'statuses');
  expectError({ statuses: ['done'] }, REQUEST_SEARCH_ERROR.STATUS_INVALID, 'statuses');
  expectError({ statuses: 'NEW' }, REQUEST_SEARCH_ERROR.STATUS_INVALID, 'statuses');
});

test('тип и источник: только значения контракта', () => {
  assert.equal(normalizeSearchQuery({ formType: 'event' }).formType, 'event');
  assert.equal(normalizeSearchQuery({ source: 'admin' }).source, 'admin');
  expectError({ formType: 'feedback' }, REQUEST_SEARCH_ERROR.FORM_TYPE_INVALID, 'formType');
  expectError({ source: 'max' }, REQUEST_SEARCH_ERROR.SOURCE_INVALID, 'source');
});

test('даты: ISO-строка или Date, диапазон полуоткрытый и упорядоченный', () => {
  const query = normalizeSearchQuery({
    createdFrom: '2026-12-01T00:00:00Z',
    createdTo: new Date('2026-12-02T00:00:00Z'),
    desiredFrom: '2026-12-05T09:00:00Z',
    desiredTo: '2026-12-06T09:00:00Z',
  });
  assert.equal(query.createdFrom, '2026-12-01T00:00:00.000Z');
  assert.equal(query.createdTo, '2026-12-02T00:00:00.000Z');
  assert.equal(query.desiredFrom, '2026-12-05T09:00:00.000Z');
  expectError({ createdFrom: 'вчера' }, REQUEST_SEARCH_ERROR.DATE_INVALID, 'createdFrom');
  expectError({ createdTo: 1764576000000 }, REQUEST_SEARCH_ERROR.DATE_INVALID, 'createdTo');
  // Неоднозначные не-ISO даты не интерпретируются молча.
  expectError({ createdFrom: '12/01/2026' }, REQUEST_SEARCH_ERROR.DATE_INVALID, 'createdFrom');
  expectError({ desiredTo: 'Dec 1 2026' }, REQUEST_SEARCH_ERROR.DATE_INVALID, 'desiredTo');
  expectError({ createdFrom: '2026-13-45T99:99' }, REQUEST_SEARCH_ERROR.DATE_INVALID, 'createdFrom');
  expectError(
    { createdFrom: '2026-12-02T00:00:00Z', createdTo: '2026-12-01T00:00:00Z' },
    REQUEST_SEARCH_ERROR.RANGE_INVALID,
    'createdFrom',
  );
  expectError(
    { desiredFrom: '2026-12-06T00:00:00Z', desiredTo: '2026-12-05T00:00:00Z' },
    REQUEST_SEARCH_ERROR.RANGE_INVALID,
    'desiredFrom',
  );
});

test('лимит и глубина: границы контракта', () => {
  assert.equal(normalizeSearchQuery({ limit: 100 }).limit, 100);
  assert.equal(normalizeSearchQuery({ offset: 9980, limit: 20 }).offset, 9980);
  expectError({ limit: 0 }, REQUEST_SEARCH_ERROR.LIMIT_INVALID, 'limit');
  expectError({ limit: 101 }, REQUEST_SEARCH_ERROR.LIMIT_INVALID, 'limit');
  expectError({ limit: 10.5 }, REQUEST_SEARCH_ERROR.LIMIT_INVALID, 'limit');
  expectError({ offset: -1 }, REQUEST_SEARCH_ERROR.OFFSET_INVALID, 'offset');
  expectError({ offset: 9990, limit: 20 }, REQUEST_SEARCH_ERROR.DEPTH_EXCEEDED, 'offset');
});

const ROW = {
  id: '11111111-1111-4111-8111-111111111111',
  number: '42',
  source: 'site',
  form_type: 'booking',
  status: 'new',
  client_name: 'Анна',
  contact_type: 'phone',
  contact_value: '+7 (908) 540-38-88',
  comment: 'Хотим впервые',
  payload: { phone: '89085403888' },
  address: 'Энгельс, ул. Тельмана, 1',
  service_id: null,
  resource_id: null,
  desired_start_at: new Date('2026-12-05T12:00:00Z'),
  people: 2,
  first_response_at: null,
  dedupe_hint: null,
  assigned_to: null,
  version: 1,
  created_at: new Date('2026-12-02T09:00:00Z'),
  updated_at: new Date('2026-12-02T09:00:00Z'),
};

test('DTO списка: без контакта, комментария, payload и адреса', () => {
  const item = mapRequestListItem(ROW);
  for (const field of ['contactValue', 'comment', 'payload', 'address']) {
    assert.equal(field in item, false, field);
  }
  const json = JSON.stringify(item);
  assert.equal(json.includes('540-38-88'), false);
  assert.equal(json.includes('Хотим впервые'), false);
  assert.equal(json.includes('Тельмана'), false);
  assert.equal(item.number, '42');
  assert.equal(item.desiredStartAt, '2026-12-05T12:00:00.000Z');
  assert.equal(item.createdAt, '2026-12-02T09:00:00.000Z');
  assert.equal(item.clientName, 'Анна');
  assert.equal(item.contactType, 'phone');
});

test('признак «без ответа»: new без first_response_at', () => {
  assert.equal(mapRequestListItem(ROW).noResponse, true);
  assert.equal(
    mapRequestListItem({ ...ROW, first_response_at: new Date('2026-12-02T10:00:00Z') }).noResponse,
    false,
  );
  // Смена статуса с создания (conflict/pending) — уже не «без ответа».
  assert.equal(mapRequestListItem({ ...ROW, status: 'conflict' }).noResponse, false);
  assert.equal(mapRequestListItem({ ...ROW, status: 'pending' }).noResponse, false);
});

test('признак «возможный дубль»: только по пометке dedupe_hint', () => {
  assert.equal(mapRequestListItem(ROW).possibleDuplicate, false);
  assert.equal(
    mapRequestListItem({ ...ROW, dedupe_hint: DEDUPE_HINT_POSSIBLE }).possibleDuplicate,
    true,
  );
  assert.equal(mapRequestListItem({ ...ROW, dedupe_hint: 'other' }).possibleDuplicate, false);
});
