// Unit-проверки правил записи US-01/T-03: сетка стартов, буферы, вместимость,
// рабочие часы, блокировки, причины отказа и независимость от TZ процесса.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import {
  REASON,
  SERVICE_RULE_ERROR,
  evaluateStart,
  isServiceAvailable,
  occupiedRange,
  serviceRuleErrors,
  startGrid,
} from '../../src/domain/booking-rules.js';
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

const evaluate = (start, overrides = {}) => evaluateStart({
  start,
  service: service(),
  workingHours: [hours()],
  now: NOW,
  ...overrides,
});

test('serviceRuleErrors: длительность, буферы и вместимость', () => {
  assert.deepEqual(serviceRuleErrors(service()), []);
  for (const durationMin of [0, -1, 1.5, '90', undefined]) {
    assert.deepEqual(serviceRuleErrors(service({ durationMin })), [SERVICE_RULE_ERROR.DURATION_INVALID]);
  }
  for (const bufferBeforeMin of [-1, 1.5, undefined]) {
    assert.deepEqual(
      serviceRuleErrors(service({ bufferBeforeMin })),
      [SERVICE_RULE_ERROR.BUFFERS_INVALID],
    );
  }
  assert.deepEqual(
    serviceRuleErrors(service({ bufferAfterMin: -1 })),
    [SERVICE_RULE_ERROR.BUFFERS_INVALID],
  );
  for (const capacityMin of [0, 1.5, undefined]) {
    assert.deepEqual(
      serviceRuleErrors(service({ capacityMin })),
      [SERVICE_RULE_ERROR.CAPACITY_INVALID],
    );
  }
  for (const capacityMax of [0, 0.5, 24]) {
    assert.deepEqual(
      serviceRuleErrors(service({ capacityMin: 25, capacityMax })),
      [SERVICE_RULE_ERROR.CAPACITY_INVALID],
    );
  }
  assert.deepEqual(
    serviceRuleErrors({ durationMin: 0, capacityMin: 0, capacityMax: 0 }),
    [
      SERVICE_RULE_ERROR.DURATION_INVALID,
      SERVICE_RULE_ERROR.BUFFERS_INVALID,
      SERVICE_RULE_ERROR.CAPACITY_INVALID,
    ],
  );
});

test('isServiceAvailable: активна, не архивирована и правила валидны', () => {
  assert.equal(isServiceAvailable(service()), true);
  assert.equal(isServiceAvailable(service({ active: false })), false);
  assert.equal(isServiceAvailable(service({ archivedAt: '2026-12-01T00:00:00.000Z' })), false);
  assert.equal(isServiceAvailable(service({ durationMin: 0 })), false);
  assert.equal(isServiceAvailable(undefined), false);
});

test('startGrid: 11:00–18:00 включительно с шагом 30 минут', () => {
  const grid = startGrid('2026-12-07');
  assert.equal(grid.length, 15);
  assert.equal(grid[0], at('11:00'));
  assert.equal(grid.at(-1), at('18:00'));
  assert.deepEqual(startGrid('2026-02-30'), []);
  assert.equal(evaluate(at('11:00')).available, true, 'первый старт доступен');
});

test('occupiedRange: занятый интервал с буферами до и после', () => {
  assert.deepEqual(
    occupiedRange({ startsAt: at('13:30'), durationMin: 90, bufferBeforeMin: 30, bufferAfterMin: 30 }),
    { startsAt: at('13:00'), endsAt: at('15:30') },
  );
  assert.deepEqual(
    occupiedRange({ startsAt: at('13:30'), durationMin: 90, bufferBeforeMin: 0, bufferAfterMin: 0 }),
    { startsAt: at('13:30'), endsAt: at('15:00') },
  );
  // 18:00 + 150 минут + буферы 30/30 = 17:30–21:00.
  assert.deepEqual(
    occupiedRange({ startsAt: at('18:00'), durationMin: 150, bufferBeforeMin: 30, bufferAfterMin: 30 }),
    { startsAt: at('17:30'), endsAt: at('21:00') },
  );
  assert.throws(
    () => occupiedRange({ startsAt: at('13:30'), durationMin: 0 }),
    RangeError,
  );
});

test('18:00 — допустимый старт; конец и буфер могут быть позже 18:00', () => {
  const result = evaluate(at('18:00'), { service: service({ durationMin: 150 }) });
  assert.deepEqual(result, { startsAt: at('18:00'), available: true, reasons: [], overCapacity: false });
});

test('старт вне окна 11:00–18:00, не по сетке или с секундами → outside_hours', () => {
  for (const hm of ['10:30', '12:15', '18:30']) {
    const result = evaluate(at(hm));
    assert.equal(result.available, false, hm);
    assert.deepEqual(result.reasons, [REASON.OUTSIDE_HOURS], hm);
  }
  for (const start of [
    at('13:30').replace(':00.000Z', ':30.000Z'),
    at('13:30').replace(':00.000Z', ':30.500Z'),
    at('18:00').replace(':00.000Z', ':30.000Z'),
  ]) {
    assert.deepEqual(evaluate(start).reasons, [REASON.OUTSIDE_HOURS], start);
  }
});

test('старт в прошлом → past', () => {
  const result = evaluate(at('11:00'), { now: at('12:00') });
  assert.equal(result.available, false);
  assert.deepEqual(result.reasons, [REASON.PAST]);
});

test('нет рабочих часов на день → closed', () => {
  const result = evaluate(at('13:00', '2026-12-06'), {
    workingHours: [hours({ dayOfWeek: 1 })],
    now: at('09:00', '2026-12-06'),
  });
  assert.equal(result.available, false);
  assert.deepEqual(result.reasons, [REASON.CLOSED]);
});

test('переход занятия через полночь → outside_hours', () => {
  const result = evaluate(at('18:00'), {
    service: service({ durationMin: 600, bufferBeforeMin: 0, bufferAfterMin: 0 }),
    now: at('10:00'),
  });
  assert.deepEqual(result.reasons, [REASON.OUTSIDE_HOURS]);
});

test('буфер до занятия не может уйти в предыдущий день', () => {
  const result = evaluate(at('11:00'), {
    service: service({ durationMin: 60, bufferBeforeMin: 700, bufferAfterMin: 0 }),
    now: at('10:00'),
  });
  assert.deepEqual(result.reasons, [REASON.OUTSIDE_HOURS]);
});

test('окончание ровно в полночь допустимо: [18:00, 00:00) не включает полночь', () => {
  const result = evaluate(at('18:00'), {
    service: service({ durationMin: 360, bufferBeforeMin: 0, bufferAfterMin: 0 }),
    now: at('10:00'),
  });
  assert.deepEqual(result.reasons, []);
  assert.equal(result.available, true);
});

test('рабочие часы сужают окно: граница закрытия включена', () => {
  const narrow = [hours({ opensAt: '12:00:00', closesAt: '14:00:00' })];
  assert.deepEqual(evaluate(at('11:30'), { workingHours: narrow }).reasons, [REASON.OUTSIDE_HOURS]);
  assert.equal(evaluate(at('12:00'), { workingHours: narrow }).available, true);
  assert.equal(evaluate(at('14:00'), { workingHours: narrow }).available, true);
  assert.deepEqual(evaluate(at('14:30'), { workingHours: narrow }).reasons, [REASON.OUTSIDE_HOURS]);
});

test('блокировки дня и ремонта: closed и resource_busy, без дублей причин', () => {
  const dayOff = (startsAt, endsAt, kind = 'day_off') => ({ startsAt, endsAt, kind });
  const closed = evaluate(at('13:30'), {
    blocks: [
      dayOff(at('00:00'), at('13:00')),
      dayOff(at('12:00'), at('23:59')),
    ],
  });
  assert.deepEqual(closed.reasons, [REASON.CLOSED]);

  for (const kind of ['vacation', 'sanitary']) {
    const result = evaluate(at('13:30'), {
      blocks: [dayOff(at('00:00'), at('23:59'), kind)],
    });
    assert.deepEqual(result.reasons, [REASON.CLOSED], kind);
  }

  const repair = evaluate(at('13:30'), {
    blocks: [{ startsAt: at('14:00'), endsAt: at('15:00'), kind: 'repair' }],
  });
  assert.deepEqual(repair.reasons, [REASON.RESOURCE_BUSY]);
});

test('границы блокировки не создают ложного пересечения', () => {
  const result = evaluate(at('13:30'), {
    blocks: [
      { startsAt: at('12:00'), endsAt: at('13:00'), kind: 'repair' },
      { startsAt: at('15:30'), endsAt: at('16:00'), kind: 'personal' },
    ],
  });
  assert.deepEqual(result.reasons, [], 'занятость 13:00–15:30 только касается блокировок');
});

test('бронь 14:00–16:00: пересечение и только буфер различаются', () => {
  const busy = [{
    startsAt: at('14:00'),
    endsAt: at('16:00'),
    occupiedStartsAt: at('13:30'),
    occupiedEndsAt: at('16:30'),
  }];

  const overlap = evaluate(at('13:30'), { busy });
  assert.deepEqual(overlap.reasons, [REASON.OVERLAP]);

  const buffer = evaluate(at('16:00'), {
    busy,
    service: service({ durationMin: 60, bufferBeforeMin: 30, bufferAfterMin: 0 }),
  });
  assert.deepEqual(buffer.reasons, [REASON.BUFFER]);

  const free = evaluate(at('16:30'), {
    busy,
    service: service({ durationMin: 60, bufferBeforeMin: 0, bufferAfterMin: 0 }),
  });
  assert.deepEqual(free.reasons, [], 'стык с occupied 16:30 не пересекается');
});

test('вместимость: capacity_max — мягкий лимит, не скрывает слот', () => {
  const over = evaluate(at('13:30'), { people: 26 });
  assert.deepEqual(over.reasons, [REASON.CAPACITY]);
  assert.equal(over.available, true, 'жёсткой недоступности нет');
  assert.equal(over.overCapacity, true);

  const atLimit = evaluate(at('13:30'), { people: 25 });
  assert.deepEqual(atLimit.reasons, []);
  assert.equal(atLimit.overCapacity, false);
});

test('people — положительное целое; иначе явная ошибка, а не тихий пропуск', () => {
  for (const people of [0, -1, 1.5, '26', Number.NaN]) {
    assert.throws(() => evaluate(at('13:30'), { people }), TypeError, String(people));
  }
  assert.throws(
    () => evaluate(at('13:30'), { people: 0, service: service({ active: false }) }),
    TypeError,
    'вход проверяется и при недоступной услуге',
  );
});

test('некорректные рабочие часы — ошибка конфигурации, а не закрытый день', () => {
  for (const invalid of [
    hours({ opensAt: '18:00:00', closesAt: '11:00:00' }),
    hours({ opensAt: 'мусор' }),
    hours({ closesAt: null }),
  ]) {
    assert.throws(
      () => evaluate(at('13:30'), { workingHours: [invalid] }),
      TypeError,
      JSON.stringify(invalid),
    );
  }
});

test('отключённая или архивная услуга → только service_unavailable', () => {
  for (const bad of [
    service({ active: false }),
    service({ archivedAt: '2026-12-01T00:00:00.000Z' }),
    service({ durationMin: 0 }),
  ]) {
    const result = evaluate(at('13:30', '2026-12-06'), { service: bad, now: at('20:00') });
    assert.equal(result.available, false);
    assert.deepEqual(result.reasons, [REASON.SERVICE_UNAVAILABLE]);
  }
});

test('evaluateStart не мутирует входные данные', () => {
  const input = {
    start: at('13:30'),
    service: service(),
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
  evaluateStart(input);
  assert.deepEqual(input, snapshot);
});

test('evaluateStart требует now: системное время не читается', () => {
  assert.throws(() => evaluateStart({
    start: at('13:30'),
    service: service(),
    workingHours: [hours()],
  }), TypeError);
});

test('результат не зависит от TZ процесса', () => {
  const href = new URL('../../src/domain/booking-rules.js', import.meta.url).href;
  const timeHref = new URL('../../src/domain/time.js', import.meta.url).href;
  const script = `
    const { evaluateStart } = await import(${JSON.stringify(href)});
    const { zonedDateTimeToUtc } = await import(${JSON.stringify(timeHref)});
    const at = (hm) => zonedDateTimeToUtc('2026-12-07T' + hm);
    const result = evaluateStart({
      start: at('13:30'),
      service: {
        active: true, archivedAt: null, durationMin: 90, capacityMin: 1,
        capacityMax: 25, bufferBeforeMin: 30, bufferAfterMin: 30,
      },
      workingHours: [{ dayOfWeek: 1, opensAt: '11:00:00', closesAt: '18:00:00', active: true }],
      blocks: [{ startsAt: at('14:00'), endsAt: at('15:00'), kind: 'repair' }],
      busy: [{
        startsAt: at('14:00'), endsAt: at('16:00'),
        occupiedStartsAt: at('13:30'), occupiedEndsAt: at('16:30'),
      }],
      people: 2,
      now: at('10:00'),
    });
    process.stdout.write(JSON.stringify(result));
  `;
  const outputs = ['UTC', 'Europe/Saratov', 'America/New_York'].map((TZ) => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: { ...process.env, TZ },
    });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout;
  });
  for (const output of outputs) {
    assert.equal(output, outputs[0]);
    assert.equal(JSON.parse(output).reasons[0], REASON.RESOURCE_BUSY);
  }
});
