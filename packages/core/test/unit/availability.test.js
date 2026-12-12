// US-03/T-01: getStartCandidates — сетка стартов и причины отказа для каждого
// кандидата. Расчёт детерминирован, не мутирует вход и не читает системное время.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getStartCandidates } from '../../src/domain/availability.js';
import { REASON } from '../../src/domain/booking-rules.js';
import { zonedDateTimeToUtc } from '../../src/domain/time.js';

const at = (hm, ymd = '2026-12-07') => zonedDateTimeToUtc(`${ymd}T${hm}`);
const NOW = at('10:00');

const service = (overrides = {}) => ({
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
  opensAt: '11:00:00',
  closesAt: '18:00:00',
  active: true,
  ...overrides,
});

const candidates = (overrides = {}) => getStartCandidates({
  date: '2026-12-07',
  service: service(),
  resource: { id: 'workshop' },
  workingHours: [hours()],
  now: NOW,
  ...overrides,
});

const byStart = (list) => new Map(list.map((candidate) => [candidate.startsAt, candidate]));

test('сетка 11:00–18:00 с шагом 30 минут: 15 кандидатов, пустой день свободен', () => {
  const list = candidates();
  assert.equal(list.length, 15);
  assert.equal(list[0].startsAt, at('11:00'));
  assert.equal(list.at(-1).startsAt, at('18:00'));
  for (const candidate of list) {
    assert.deepEqual(candidate, {
      startsAt: candidate.startsAt,
      available: true,
      reasons: [],
      overCapacity: false,
    });
  }
});

test('услуга 150 минут: старт 18:00 разрешён, конец и буфер позже 18:00', () => {
  const list = candidates({ service: service({ durationMin: 150 }) });
  const last = byStart(list).get(at('18:00'));
  assert.equal(last.available, true);
  assert.deepEqual(last.reasons, []);
});

test('бронь 14:00–16:00 с буферами: overlap, buffer и свободные стыки', () => {
  const busy = [{
    startsAt: at('14:00'),
    endsAt: at('16:00'),
    occupiedStartsAt: at('13:30'),
    occupiedEndsAt: at('16:30'),
  }];
  const map = byStart(candidates({ busy }));
  assert.deepEqual(map.get(at('13:30')).reasons, [REASON.OVERLAP]);
  assert.deepEqual(map.get(at('12:00')).reasons, [REASON.BUFFER]);
  assert.deepEqual(map.get(at('16:30')).reasons, [REASON.BUFFER]);
  assert.deepEqual(map.get(at('11:00')).reasons, []);
  assert.deepEqual(map.get(at('17:00')).reasons, [], 'стык с occupied 16:30 не пересекается');
});

test('выходной: все кандидаты closed, даже если услуга активна', () => {
  const list = candidates({ workingHours: [hours({ dayOfWeek: 2 })] });
  assert.equal(list.length, 15);
  for (const candidate of list) {
    assert.equal(candidate.available, false);
    assert.deepEqual(candidate.reasons, [REASON.CLOSED]);
  }
});

test('отпуск на весь день и пересекающиеся блокировки без дублей причин', () => {
  const vacation = candidates({
    blocks: [{ startsAt: at('00:00'), endsAt: at('23:59'), kind: 'vacation' }],
  });
  for (const candidate of vacation) {
    assert.deepEqual(candidate.reasons, [REASON.CLOSED]);
  }

  const overlapping = candidates({
    blocks: [
      { startsAt: at('00:00'), endsAt: at('13:00'), kind: 'day_off' },
      { startsAt: at('12:00'), endsAt: at('23:59'), kind: 'day_off' },
    ],
  });
  for (const candidate of overlapping) {
    assert.deepEqual(candidate.reasons, [REASON.CLOSED]);
  }
});

test('вместимость: мягкий лимит помечает capacity, но не скрывает старты', () => {
  const over = candidates({ people: 26 });
  for (const candidate of over) {
    assert.equal(candidate.available, true);
    assert.equal(candidate.overCapacity, true);
    assert.deepEqual(candidate.reasons, [REASON.CAPACITY]);
  }
  const atLimit = candidates({ people: 25 });
  for (const candidate of atLimit) {
    assert.equal(candidate.overCapacity, false);
    assert.deepEqual(candidate.reasons, []);
  }
});

test('прошлое: старты раньше now получают past, now включительно — нет', () => {
  const map = byStart(candidates({ now: at('14:00') }));
  assert.deepEqual(map.get(at('13:30')).reasons, [REASON.PAST]);
  assert.deepEqual(map.get(at('14:00')).reasons, []);
});

test('рабочие часы сужают окно: 12:00–14:00', () => {
  const map = byStart(candidates({
    workingHours: [hours({ opensAt: '12:00:00', closesAt: '14:00:00' })],
  }));
  assert.deepEqual(map.get(at('11:30')).reasons, [REASON.OUTSIDE_HOURS]);
  assert.deepEqual(map.get(at('12:00')).reasons, []);
  assert.deepEqual(map.get(at('14:00')).reasons, []);
  assert.deepEqual(map.get(at('14:30')).reasons, [REASON.OUTSIDE_HOURS]);
});

test('отключённая услуга: все кандидаты service_unavailable', () => {
  const list = candidates({ service: service({ active: false }) });
  assert.equal(list.length, 15);
  for (const candidate of list) {
    assert.equal(candidate.available, false);
    assert.deepEqual(candidate.reasons, [REASON.SERVICE_UNAVAILABLE]);
  }
});

test('некорректная дата — явная ошибка, а не пустая выдача', () => {
  for (const date of ['2026-02-30', '2026-13-01', '07.12.2026', undefined]) {
    assert.throws(() => candidates({ date }), TypeError, String(date));
  }
});

test('now обязателен, people — положительное целое', () => {
  assert.throws(() => candidates({ now: undefined }), TypeError);
  for (const people of [0, -1, 1.5, '2']) {
    assert.throws(() => candidates({ people }), TypeError, String(people));
  }
});

test('расчёт детерминирован и не мутирует входные данные', () => {
  const input = {
    date: '2026-12-07',
    service: service(),
    resource: { id: 'workshop' },
    workingHours: [hours()],
    blocks: [{ startsAt: at('14:00'), endsAt: at('15:00'), kind: 'repair' }],
    busy: [{
      startsAt: at('14:00'),
      endsAt: at('16:00'),
      occupiedStartsAt: at('13:30'),
      occupiedEndsAt: at('16:30'),
    }],
    people: 2,
    now: NOW,
  };
  const snapshot = structuredClone(input);
  const first = getStartCandidates(input);
  assert.deepEqual(input, snapshot);
  assert.deepEqual(getStartCandidates(input), first);
});