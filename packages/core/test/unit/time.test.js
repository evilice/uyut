// Unit-проверки времени US-01/T-03: календарь, границы дня, локальные части
// и независимость от TZ процесса. Все функции чистые.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import {
  formatTimeOfDay,
  localDateTimeParts,
  localDayBounds,
  parseDateOnly,
  parseTimeOfDay,
  zonedDateTimeToUtc,
} from '../../src/domain/time.js';

test('zonedDateTimeToUtc: валидная календарная дата и время', () => {
  assert.equal(zonedDateTimeToUtc('2026-12-07T11:00'), '2026-12-07T07:00:00.000Z');
  assert.equal(zonedDateTimeToUtc('2026-12-07T18:00'), '2026-12-07T14:00:00.000Z');
  // Граница месяца и года.
  assert.equal(zonedDateTimeToUtc('2026-12-31T23:30'), '2026-12-31T19:30:00.000Z');
  assert.equal(zonedDateTimeToUtc('2027-01-01T00:00'), '2026-12-31T20:00:00.000Z');
});

test('zonedDateTimeToUtc: некалендарные и несуществующие значения → null', () => {
  for (const value of [
    '2026-02-30T12:00', '2026-02-29T12:00', '2026-13-01T12:00',
    '2026-12-07T24:00', '2026-12-07T12:60', '2026-12-07 12:00',
    '2026-12-07', '', null, undefined, 42,
  ]) {
    assert.equal(zonedDateTimeToUtc(value), null, String(value));
  }
});

test('parseDateOnly: день, валидация календаря и ISO-день недели', () => {
  assert.deepEqual(parseDateOnly('2026-12-07'), {
    ymd: '2026-12-07', year: 2026, month: 12, day: 7, weekday: 1,
  });
  assert.equal(parseDateOnly('2026-12-06').weekday, 7, 'воскресенье = 7');
  assert.equal(parseDateOnly('2026-12-13').weekday, 7);
  for (const value of ['2026-02-30', '2026-13-01', '2026-12-7', '07.12.2026', '', null]) {
    assert.equal(parseDateOnly(value), null, String(value));
  }
});

test('localDayBounds: границы дня в Europe/Saratov, а не в UTC', () => {
  assert.deepEqual(localDayBounds('2026-12-07'), {
    startsAt: '2026-12-06T20:00:00.000Z',
    endsAt: '2026-12-07T20:00:00.000Z',
  });
  // Смена месяца и года.
  assert.deepEqual(localDayBounds('2026-12-31'), {
    startsAt: '2026-12-30T20:00:00.000Z',
    endsAt: '2026-12-31T20:00:00.000Z',
  });
  assert.equal(localDayBounds('2026-02-31'), null);
});

test('parseTimeOfDay и formatTimeOfDay: time PostgreSQL и минуты суток', () => {
  assert.equal(parseTimeOfDay('11:00'), 660);
  assert.equal(parseTimeOfDay('11:00:00'), 660);
  assert.equal(parseTimeOfDay('18:00:00'), 1080);
  assert.equal(parseTimeOfDay('00:00'), 0);
  assert.equal(parseTimeOfDay('23:59:59'), 1439);
  for (const value of ['24:00', '11:60', '11', '11:0', '', null]) {
    assert.equal(parseTimeOfDay(value), null, String(value));
  }

  assert.equal(formatTimeOfDay(660), '11:00');
  assert.equal(formatTimeOfDay(0), '00:00');
  assert.equal(formatTimeOfDay(1439), '23:59');
  assert.throws(() => formatTimeOfDay(1440), RangeError);
  assert.throws(() => formatTimeOfDay(-1), RangeError);
  assert.throws(() => formatTimeOfDay(60.5), RangeError);
});

test('localDateTimeParts: локальные компоненты и результат не зависит от TZ процесса', () => {
  assert.deepEqual(
    {
      ymd: localDateTimeParts('2026-12-07T09:30:00.000Z').ymd,
      hm: localDateTimeParts('2026-12-07T09:30:00.000Z').hm,
      weekday: localDateTimeParts('2026-12-07T09:30:00.000Z').weekday,
    },
    { ymd: '2026-12-07', hm: '13:30', weekday: 1 },
  );
  assert.equal(localDateTimeParts('not-a-date'), null);
  assert.equal(localDateTimeParts('2026-12-07'), null, 'дата без TZ не является моментом');

  const href = new URL('../../src/domain/time.js', import.meta.url).href;
  const script = `
    const { localDateTimeParts } = await import(${JSON.stringify(href)});
    process.stdout.write(JSON.stringify(localDateTimeParts('2026-12-07T09:30:00.000Z')));
  `;
  const outputs = ['UTC', 'Europe/Saratov', 'America/New_York'].map((TZ) => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: { ...process.env, TZ },
    });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout;
  });
  for (const output of outputs) assert.equal(output, outputs[0]);
});
