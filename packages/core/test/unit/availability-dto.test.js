// US-03/T-03: проекции публичного/админского DTO, привязка конфликтов,
// валидация запроса и аудитории. Публичный JSON сканируется на отсутствие
// причин, людей, контактов и ID броней/заявок. Запуск: npm test.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getStartCandidates } from '../../src/domain/availability.js';
import { REASON } from '../../src/domain/booking-rules.js';
import {
  AUDIENCE,
  toAdminAvailability,
  toPublicAvailability,
} from '../../src/domain/dto.js';
import { zonedDateTimeToUtc } from '../../src/domain/time.js';
import { DatabaseUnavailableError } from '../../src/db/errors.js';
import {
  AvailabilityServiceError,
  AVAILABILITY_ERROR,
  getAvailability,
  normalizeAvailabilityQuery,
} from '../../src/services/availability.js';

const at = (hm, ymd = '2026-12-07') => zonedDateTimeToUtc(`${ymd}T${hm}`);
const NOW = at('10:00');

const SERVICE_ID = '22222222-2222-2222-2222-222222222222';
const RESOURCE_ID = '11111111-1111-1111-1111-111111111111';
const REQUEST_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

const service = (overrides = {}) => ({
  id: SERVICE_ID,
  active: true,
  archivedAt: null,
  durationMin: 90,
  capacityMin: 1,
  capacityMax: 25,
  bufferBeforeMin: 30,
  bufferAfterMin: 30,
  ...overrides,
});

const hours = (overrides = {}) => ({
  dayOfWeek: 1,
  opensAt: '11:00',
  closesAt: '18:00',
  active: true,
  ...overrides,
});

const booking = {
  startsAt: at('14:00'),
  endsAt: at('16:00'),
  occupiedStartsAt: at('13:30'),
  occupiedEndsAt: at('16:30'),
  serviceId: SERVICE_ID,
  requestId: REQUEST_ID,
  people: 4,
};

const query = {
  serviceId: SERVICE_ID,
  date: '2026-12-07',
  people: 2,
  resourceId: RESOURCE_ID,
};

function compute({ service: svc = service(), busy = [booking], blocks = [], people = 2, workingHours = [hours()] } = {}) {
  const context = { blocks, busy };
  const candidates = getStartCandidates({
    date: query.date,
    service: svc,
    resource: { id: RESOURCE_ID },
    workingHours,
    blocks,
    busy,
    people,
    now: NOW,
  });
  return { svc, context, candidates };
}

const byStart = (list) => new Map(list.map((item) => [item.startsAt, item]));

test('публичный DTO: точные ключи, free/busy по занятости', () => {
  const { candidates } = compute();
  const pub = toPublicAvailability({ query, candidates });

  assert.deepEqual(Object.keys(pub), ['date', 'serviceId', 'slots', 'alternatives']);
  assert.equal(pub.date, query.date);
  assert.equal(pub.serviceId, SERVICE_ID);
  assert.deepEqual(pub.alternatives, []);
  assert.equal(pub.slots.length, 15);
  for (const slot of pub.slots) {
    assert.deepEqual(Object.keys(slot), ['startsAt', 'status']);
    assert.ok(slot.status === 'free' || slot.status === 'busy');
  }
  const map = byStart(pub.slots);
  assert.equal(map.get(at('11:00')).status, 'free');
  assert.equal(map.get(at('12:00')).status, 'busy');
  assert.equal(map.get(at('13:30')).status, 'busy');
  assert.equal(map.get(at('17:00')).status, 'free');
});

test('публичный JSON не содержит причин, людей, контактов и ID броней/заявок', () => {
  const { candidates } = compute();
  const pub = toPublicAvailability({ query, candidates });
  const json = JSON.stringify(pub);

  assert.ok(!json.includes(REQUEST_ID), 'requestId не раскрыт');
  assert.ok(!json.includes(RESOURCE_ID), 'resourceId не раскрыт');
  for (const forbidden of [
    'request', 'booking', 'people', 'reason', 'conflict',
    'resourceId', 'overCapacity', 'capacity', 'contact', 'phone',
    'Анна', '+7908',
  ]) {
    assert.ok(!json.toLowerCase().includes(forbidden.toLowerCase()), `нет "${forbidden}"`);
  }
});

test('админский DTO: причины и ссылка на конфликтующую заявку', () => {
  const { svc, context, candidates } = compute();
  const admin = toAdminAvailability({ query, context, service: svc, candidates });

  assert.deepEqual(Object.keys(admin), [
    'date', 'serviceId', 'resourceId', 'people', 'reasons', 'slots', 'alternatives',
  ]);
  assert.equal(admin.resourceId, RESOURCE_ID);
  assert.equal(admin.people, 2);
  assert.deepEqual(admin.reasons, []);

  const map = byStart(admin.slots);
  const overlap = map.get(at('13:30'));
  assert.deepEqual(overlap.reasons, [REASON.OVERLAP]);
  assert.deepEqual(overlap.conflicts, [{
    type: 'booking',
    reason: REASON.OVERLAP,
    requestId: REQUEST_ID,
    serviceId: SERVICE_ID,
    startsAt: at('14:00'),
    endsAt: at('16:00'),
  }]);

  const buffer = map.get(at('12:00'));
  assert.deepEqual(buffer.reasons, [REASON.BUFFER]);
  assert.equal(buffer.conflicts.length, 1);
  assert.equal(buffer.conflicts[0].reason, REASON.BUFFER);
  assert.equal(buffer.conflicts[0].requestId, REQUEST_ID);

  const free = map.get(at('17:00'));
  assert.deepEqual(free.reasons, []);
  assert.deepEqual(free.conflicts, []);
  assert.equal(free.available, true);
});

test('админский DTO: блокировка даёт ссылку с kind и причиной', () => {
  const repair = { id: 'block-1', kind: 'repair', startsAt: at('13:00'), endsAt: at('13:30') };
  const { svc, context, candidates } = compute({ blocks: [repair] });
  const admin = toAdminAvailability({ query, context, service: svc, candidates });
  const slot = byStart(admin.slots).get(at('11:30'));
  assert.deepEqual(slot.reasons, [REASON.RESOURCE_BUSY]);
  assert.deepEqual(slot.conflicts, [{
    type: 'block',
    reason: REASON.RESOURCE_BUSY,
    blockId: 'block-1',
    kind: 'repair',
    startsAt: at('13:00'),
    endsAt: at('13:30'),
  }]);

  const dayOff = { id: 'block-2', kind: 'day_off', startsAt: at('00:00'), endsAt: at('23:59') };
  const closed = compute({ blocks: [dayOff], busy: [] });
  const closedAdmin = toAdminAvailability({
    query, context: closed.context, service: closed.svc, candidates: closed.candidates,
  });
  for (const item of closedAdmin.slots) {
    assert.deepEqual(item.reasons, [REASON.CLOSED]);
    assert.equal(item.conflicts[0].reason, REASON.CLOSED);
    assert.equal(item.conflicts[0].kind, 'day_off');
  }
});

test('сверх вместимости: админ видит available, клиент — занято', () => {
  const over = compute({ people: 26, busy: [] });
  const admin = toAdminAvailability({
    query: { ...query, people: 26 }, context: over.context, service: over.svc, candidates: over.candidates,
  });
  for (const slot of admin.slots) {
    assert.equal(slot.available, true);
    assert.equal(slot.overCapacity, true);
    assert.deepEqual(slot.reasons, [REASON.CAPACITY]);
    assert.deepEqual(slot.conflicts, []);
  }
  const pub = toPublicAvailability({ query: { ...query, people: 26 }, candidates: over.candidates });
  for (const slot of pub.slots) {
    assert.equal(slot.status, 'busy');
  }

  const atLimit = compute({ people: 25, busy: [] });
  const pubLimit = toPublicAvailability({ query: { ...query, people: 25 }, candidates: atLimit.candidates });
  assert.equal(byStart(pubLimit.slots).get(at('11:00')).status, 'free');
});

test('отключённая услуга и битые правила: service_unavailable без ошибок проекции', () => {
  for (const svc of [service({ active: false }), service({ durationMin: 0 })]) {
    const { context, candidates } = compute({ service: svc });
    const admin = toAdminAvailability({ query, context, service: svc, candidates });
    assert.equal(admin.slots.length, 15);
    for (const slot of admin.slots) {
      assert.equal(slot.available, false);
      assert.deepEqual(slot.reasons, [REASON.SERVICE_UNAVAILABLE]);
      assert.deepEqual(slot.conflicts, []);
    }
    const pub = toPublicAvailability({ query, candidates });
    for (const slot of pub.slots) {
      assert.equal(slot.status, 'busy');
    }
  }
});

test('прошедший день: пустая выдача, причина past только у админа', () => {
  const { svc, context } = compute();
  const admin = toAdminAvailability({
    query, context, service: svc, candidates: [], dayReasons: [REASON.PAST],
  });
  assert.deepEqual(admin.slots, []);
  assert.deepEqual(admin.reasons, [REASON.PAST]);

  const pub = toPublicAvailability({ query, candidates: [] });
  assert.deepEqual(pub.slots, []);
  assert.ok(!('reasons' in pub), 'публичный DTO не содержит причин');
});

test('выходной: closed по рабочим часам, конфликтов нет', () => {
  const { svc, context, candidates } = compute({ workingHours: [hours({ dayOfWeek: 2 })], busy: [] });
  const admin = toAdminAvailability({ query, context, service: svc, candidates });
  for (const slot of admin.slots) {
    assert.deepEqual(slot.reasons, [REASON.CLOSED]);
    assert.deepEqual(slot.conflicts, []);
  }
});

test('normalizeAvailabilityQuery: значения по умолчанию и нормализация', () => {
  assert.deepEqual(normalizeAvailabilityQuery({ serviceId: SERVICE_ID, date: '2026-12-07' }), {
    serviceId: SERVICE_ID,
    date: '2026-12-07',
    people: 1,
    resourceId: null,
  });
  assert.deepEqual(normalizeAvailabilityQuery(query), query);
});

test('normalizeAvailabilityQuery: некорректные параметры — 422 с кодом и полем', () => {
  const cases = [
    [{ ...query, serviceId: 'not-uuid' }, AVAILABILITY_ERROR.INVALID_ID, 'serviceId'],
    [{ ...query, resourceId: 'not-uuid' }, AVAILABILITY_ERROR.INVALID_ID, 'resourceId'],
    [{ ...query, date: '2026-02-30' }, AVAILABILITY_ERROR.DATE_INVALID, 'date'],
    [{ ...query, date: '07.12.2026' }, AVAILABILITY_ERROR.DATE_INVALID, 'date'],
    [{ ...query, people: 0 }, AVAILABILITY_ERROR.PEOPLE_INVALID, 'people'],
    [{ ...query, people: -1 }, AVAILABILITY_ERROR.PEOPLE_INVALID, 'people'],
    [{ ...query, people: 1.5 }, AVAILABILITY_ERROR.PEOPLE_INVALID, 'people'],
    [{ ...query, people: '2' }, AVAILABILITY_ERROR.PEOPLE_INVALID, 'people'],
  ];
  for (const [input, code, field] of cases) {
    assert.throws(
      () => normalizeAvailabilityQuery(input),
      (error) => error instanceof AvailabilityServiceError
        && error.status === 422 && error.code === code && error.field === field,
      JSON.stringify(input),
    );
  }
  for (const input of [null, [], 'x', undefined]) {
    assert.throws(() => normalizeAvailabilityQuery(input), AvailabilityServiceError);
  }
});

test('неизвестная аудитория — 422 до обращения к БД', async () => {
  await assert.rejects(
    getAvailability(query, { audience: 'root' }),
    (error) => error instanceof AvailabilityServiceError
      && error.status === 422 && error.code === AVAILABILITY_ERROR.AUDIENCE_INVALID,
  );
  assert.equal(AUDIENCE.PUBLIC, 'public');
  assert.equal(AUDIENCE.ADMIN, 'admin');
});

test('недоступная БД пробрасывается как DB_UNAVAILABLE (адаптер даст 503)', async () => {
  const pool = {
    connect: async () => {
      throw new Error('Connection terminated unexpectedly');
    },
  };
  await assert.rejects(
    getAvailability(query, { pool, now: NOW }),
    (error) => error instanceof DatabaseUnavailableError && error.code === 'DB_UNAVAILABLE',
  );
});