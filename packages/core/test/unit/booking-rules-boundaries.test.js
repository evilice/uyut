// Регрессия правил записи US-01/T-06: граничные значения окна, буферов,
// длительности и вместимости, property-тесты интервалов и нормализации,
// независимость от TZ процесса и неизменность подтверждённой брони при
// изменении правил услуги.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  REASON,
  SERVICE_RULE_ERROR,
  evaluateStart,
  occupiedRange,
  serviceRuleErrors,
  startGrid,
} from '../../src/domain/booking-rules.js';
import {
  interval,
  intervalContains,
  intervalsOverlap,
  mergeIntervals,
} from '../../src/domain/intervals.js';
import {
  formatTimeOfDay,
  localDateTimeParts,
  parseTimeOfDay,
  zonedDateTimeToUtc,
} from '../../src/domain/time.js';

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

const evaluate = (start, overrides = {}) => evaluateStart({
  start,
  service: service(),
  workingHours: [hours()],
  now: NOW,
  ...overrides,
});

// Детерминированный PRNG: property-тесты должны воспроизводиться в CI без
// новой зависимости вроде fast-check.
function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const randomInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));

test('граница окна: 10:59 и 17:59 отклоняются, 11:00 и 18:00 включены', () => {
  const table = [
    ['10:30', REASON.OUTSIDE_HOURS],
    ['10:59', REASON.OUTSIDE_HOURS],
    ['11:00', null],
    ['17:59', REASON.OUTSIDE_HOURS],
    ['18:00', null],
    ['18:30', REASON.OUTSIDE_HOURS],
  ];

  for (const [hm, reason] of table) {
    const result = evaluate(at(hm));
    if (reason === null) {
      assert.equal(result.available, true, hm);
      assert.deepEqual(result.reasons, [], hm);
    } else {
      assert.equal(result.available, false, hm);
      assert.deepEqual(result.reasons, [reason], hm);
    }
  }
});

test('сетка стартов не выходит за 11:00–18:00', () => {
  const grid = startGrid('2026-12-07');
  assert.equal(grid[0], at('11:00'));
  assert.equal(grid.at(-1), at('18:00'));
  assert.ok(grid.every((start) => {
    const local = localDateTimeParts(start);
    return local.hm >= '11:00' && local.hm <= '18:00';
  }));
});

test('буфер до и после: стык свободен, минута внутри буфера занята', () => {
  const busyBefore = [{
    startsAt: at('12:00'),
    endsAt: at('13:30'),
  }];
  assert.deepEqual(
    evaluate(at('14:00'), { busy: busyBefore }).reasons,
    [],
    'буфер до 30 минут заканчивается ровно в 13:30',
  );
  assert.deepEqual(
    evaluate(at('14:00'), {
      busy: [{ startsAt: at('12:00'), endsAt: at('13:31') }],
    }).reasons,
    [REASON.BUFFER],
    'занятость заходит на одну минуту в буфер',
  );

  const busyAfter = [{
    startsAt: at('16:00'),
    endsAt: at('17:00'),
  }];
  assert.deepEqual(
    evaluate(at('14:00'), { busy: busyAfter }).reasons,
    [],
    'буфер после 30 минут заканчивается ровно в 16:00',
  );
  assert.deepEqual(
    evaluate(at('14:00'), {
      busy: [{ startsAt: at('15:59'), endsAt: at('17:00') }],
    }).reasons,
    [REASON.BUFFER],
    'занятость начинается на минуту раньше конца буфера',
  );
});

test('нулевая длительность невалидна, максимальная конфигурация не проходит день', () => {
  assert.deepEqual(
    serviceRuleErrors(service({ durationMin: 0 })),
    [SERVICE_RULE_ERROR.DURATION_INVALID],
  );
  assert.deepEqual(serviceRuleErrors(service({ durationMin: 1 })), []);
  assert.deepEqual(serviceRuleErrors(service({ durationMin: 1440 })), []);

  const shortest = evaluate(at('18:00'), {
    service: service({ durationMin: 1, bufferBeforeMin: 0, bufferAfterMin: 0 }),
  });
  assert.equal(shortest.available, true);
  assert.deepEqual(shortest.reasons, []);

  const fullDay = evaluate(at('18:00'), {
    service: service({ durationMin: 1440, bufferBeforeMin: 0, bufferAfterMin: 0 }),
  });
  assert.equal(fullDay.available, false);
  assert.deepEqual(fullDay.reasons, [REASON.OUTSIDE_HOURS]);
});

test('вместимость на границе: ровно capacity_max допустима, выше — мягкий лимит', () => {
  const exact = evaluate(at('13:30'), {
    service: service({ capacityMin: 5, capacityMax: 5 }),
    people: 5,
  });
  assert.equal(exact.available, true);
  assert.equal(exact.overCapacity, false);
  assert.deepEqual(exact.reasons, []);

  const over = evaluate(at('13:30'), {
    service: service({ capacityMin: 5, capacityMax: 5 }),
    people: 6,
  });
  assert.equal(over.available, true, 'capacity_max — мягкий лимит');
  assert.equal(over.overCapacity, true);
  assert.deepEqual(over.reasons, [REASON.CAPACITY]);
});

test('property: пересечение симметрично, стык [start, end) не пересекается', () => {
  const rng = prng(20261206);

  for (let index = 0; index < 500; index += 1) {
    const aStart = randomInt(rng, 0, 1_000_000);
    const aEnd = aStart + randomInt(rng, 1, 10_000);
    const bStart = randomInt(rng, 0, 1_100_000);
    const bEnd = bStart + randomInt(rng, 1, 10_000);
    const a = interval(aStart, aEnd);
    const b = interval(bStart, bEnd);

    assert.equal(intervalsOverlap(a, b), intervalsOverlap(b, a));
    assert.equal(intervalsOverlap(a, b), aStart < bEnd && bStart < aEnd);

    const touching = interval(aEnd, aEnd + randomInt(rng, 1, 1_000));
    assert.equal(intervalsOverlap(a, touching), false);
  }
});

test('property: mergeIntervals идемпотентен и покрывает исходные интервалы', () => {
  const rng = prng(20261207);

  for (let index = 0; index < 200; index += 1) {
    const input = Array.from({ length: randomInt(rng, 0, 12) }, () => {
      const start = randomInt(rng, 0, 100_000);
      return interval(start, start + randomInt(rng, 1, 5_000));
    });

    const once = mergeIntervals(input);
    const twice = mergeIntervals(once);

    assert.deepEqual(twice, once, 'повторное слияние не меняет результат');
    for (let position = 1; position < once.length; position += 1) {
      assert.ok(once[position - 1].start < once[position].start);
      assert.ok(once[position - 1].end < once[position].start);
    }
    for (const item of input) {
      assert.ok(once.some((merged) => intervalContains(merged, item)));
    }
  }
});

test('property: нормализация времени идемпотентна', () => {
  const rng = prng(20261208);

  for (let index = 0; index < 200; index += 1) {
    const ymd = `2026-${String(randomInt(rng, 1, 12)).padStart(2, '0')}-${String(
      randomInt(rng, 1, 28),
    ).padStart(2, '0')}`;
    const hm = `${String(randomInt(rng, 0, 23)).padStart(2, '0')}:${String(
      randomInt(rng, 0, 59),
    ).padStart(2, '0')}`;

    const utc = zonedDateTimeToUtc(`${ymd}T${hm}`);
    assert.ok(utc, `${ymd}T${hm}`);
    const local = localDateTimeParts(utc);
    assert.equal(`${local.ymd}T${local.hm}`, `${ymd}T${hm}`);
    assert.equal(zonedDateTimeToUtc(`${local.ymd}T${local.hm}`), utc);

    const minutes = parseTimeOfDay(local.hm);
    assert.equal(parseTimeOfDay(formatTimeOfDay(minutes)), minutes);
  }
});

test('изменение правил услуги не переписывает подтверждённую бронь', () => {
  // US-04/T-01 сохранил эти значения в bookings (схема — 0014_bookings.sql,
  // инвариант на уровне БД проверяет schema-bookings.test.js). Фикстура
  // фиксирует доменный инвариант: занятость брони считается по копии
  // длительности и буферов, а не по текущим правилам услуги.
  const booking = Object.freeze({
    startsAt: at('14:00'),
    endsAt: at('16:00'),
    durationMin: 120,
    bufferBeforeMin: 30,
    bufferAfterMin: 30,
  });
  const occupiedAtConfirmation = occupiedRange(booking);
  assert.deepEqual(occupiedAtConfirmation, {
    startsAt: at('13:30'),
    endsAt: at('16:30'),
  });

  const busy = [{
    startsAt: booking.startsAt,
    endsAt: booking.endsAt,
    occupiedStartsAt: occupiedAtConfirmation.startsAt,
    occupiedEndsAt: occupiedAtConfirmation.endsAt,
  }];

  // Владелец меняет правила услуги после подтверждения: длительность и буферы
  // стали другими. Старая бронь по-прежнему занимает свои 13:30–16:30.
  const changedService = service({
    durationMin: 30,
    bufferBeforeMin: 0,
    bufferAfterMin: 0,
  });
  const candidate = evaluate(at('16:00'), { service: changedService, busy });

  assert.equal(candidate.available, false, 'буфер брони — жёсткий конфликт');
  assert.deepEqual(
    candidate.reasons,
    [REASON.BUFFER],
    'кандидат не пересекает саму бронь, но попадает в её скопированный буфер',
  );
  assert.deepEqual(occupiedRange(booking), occupiedAtConfirmation);
});
