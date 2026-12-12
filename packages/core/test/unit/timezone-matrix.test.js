// US-01/T-06: правила времени и стартов не зависят от TZ процесса.
// Дочерний процесс импортирует домен под каждым TZ и печатает один и тот же
// снимок; сравнение снимков ловит утечку локального времени в расчёты.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { localDayBounds, zonedDateTimeToUtc } from '../../src/domain/time.js';

const PROBE = fileURLToPath(new URL('../helpers/timezone-probe.js', import.meta.url));
const TIME_ZONES = ['UTC', 'Europe/Saratov', 'America/New_York'];

test('доменные правила одинаковы при TZ=UTC, Europe/Saratov и America/New_York', () => {
  const outputs = TIME_ZONES.map((TZ) => {
    const child = spawnSync(process.execPath, [PROBE], {
      encoding: 'utf8',
      env: { ...process.env, TZ },
    });
    assert.equal(child.status, 0, `${TZ}: ${child.stderr}`);
    return JSON.parse(child.stdout);
  });

  for (const [index, output] of outputs.entries()) {
    assert.deepEqual(output, outputs[0], TIME_ZONES[index]);
  }
  assert.equal(outputs[0].grid[0], '2026-12-07T07:00:00.000Z');
  assert.equal(outputs[0].grid.at(-1), '2026-12-07T14:00:00.000Z');
  assert.equal(outputs[0].day.startsAt, '2026-12-06T20:00:00.000Z');
  assert.equal(outputs[0].reverse, '2026-12-07T09:30:00.000Z');
  assert.deepEqual(outputs[0].scenarios[0].reasons, ['resource_busy']);
  assert.deepEqual(outputs[0].scenarios[1].reasons, ['outside_hours']);
  assert.equal(outputs[0].scenarios[2].available, true);
  assert.equal(outputs[0].availability.length, 15);
  assert.deepEqual(outputs[0].availability[2].reasons, ['buffer'], 'старт 12:00');
  assert.deepEqual(outputs[0].availability.at(-1).reasons, [], 'старт 18:00');
});

test('IANA-зона с переходами: сутки 23 и 25 часов считаются календарём', () => {
  const spring = localDayBounds('2026-03-08', 'America/New_York');
  assert.deepEqual(spring, {
    startsAt: '2026-03-08T05:00:00.000Z',
    endsAt: '2026-03-09T04:00:00.000Z',
  });
  assert.equal(
    (Date.parse(spring.endsAt) - Date.parse(spring.startsAt)) / 3_600_000,
    23,
  );

  const autumn = localDayBounds('2026-11-01', 'America/New_York');
  assert.deepEqual(autumn, {
    startsAt: '2026-11-01T04:00:00.000Z',
    endsAt: '2026-11-02T05:00:00.000Z',
  });
  assert.equal(
    (Date.parse(autumn.endsAt) - Date.parse(autumn.startsAt)) / 3_600_000,
    25,
  );

  assert.equal(
    zonedDateTimeToUtc('2026-03-08T15:00', 'America/New_York'),
    '2026-03-08T19:00:00.000Z',
  );
  assert.equal(
    zonedDateTimeToUtc('2026-11-01T15:00', 'America/New_York'),
    '2026-11-01T20:00:00.000Z',
  );
});
