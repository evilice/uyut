// Unit-проверки полуинтервалов US-01/T-03: границы [start, end), пересечение,
// вложенность и слияние занятых интервалов. Входные данные не мутируются.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  interval,
  intervalContains,
  intervalsOverlap,
  mergeIntervals,
  parseInstant,
} from '../../src/domain/intervals.js';

test('parseInstant: Date, число и ISO с зоной; дата без зоны отклоняется', () => {
  const iso = '2026-12-07T09:30:00.000Z';
  const ms = Date.parse(iso);
  assert.equal(parseInstant(iso), ms);
  assert.equal(parseInstant(new Date(ms)), ms);
  assert.equal(parseInstant(ms), ms);
  assert.equal(parseInstant('2026-12-07T13:30:00+04:00'), ms);
  for (const value of [
    '2026-12-07T13:30', '2026-12-07', 'not-a-date', '', null, undefined,
    Number.NaN, Number.POSITIVE_INFINITY, new Date(Number.NaN),
  ]) {
    assert.equal(parseInstant(value), null, String(value));
  }
});

test('interval: только положительный полуинтервал', () => {
  assert.deepEqual(interval(10, 20), { start: 10, end: 20 });
  assert.throws(() => interval(10, 10), RangeError);
  assert.throws(() => interval(20, 10), RangeError);
  assert.throws(() => interval(Number.NaN, 20), TypeError);
});

test('intervalsOverlap: стык [start, end) не пересекается, минута — пересекается', () => {
  const a = interval(10, 20);
  assert.equal(intervalsOverlap(a, interval(20, 30)), false);
  assert.equal(intervalsOverlap(a, interval(0, 10)), false);
  assert.equal(intervalsOverlap(a, interval(19, 30)), true);
  assert.equal(intervalsOverlap(a, interval(10, 20)), true);
  // Симметрично.
  assert.equal(intervalsOverlap(interval(20, 30), a), false);
});

test('intervalContains: вложенность включает равные границы', () => {
  const outer = interval(10, 20);
  assert.equal(intervalContains(outer, interval(10, 20)), true);
  assert.equal(intervalContains(outer, interval(12, 18)), true);
  assert.equal(intervalContains(outer, interval(10, 21)), false);
  assert.equal(intervalContains(outer, interval(9, 20)), false);
  assert.equal(intervalContains(outer, interval(20, 30)), false);
});

test('mergeIntervals: сортировка, стыки, вложенность и отсутствие мутаций', () => {
  const input = [
    interval(30, 40),
    interval(10, 20),
    interval(20, 25),
    interval(5, 15),
    interval(100, 110),
    interval(105, 120),
  ];
  const snapshot = structuredClone(input);
  assert.deepEqual(mergeIntervals(input), [
    { start: 5, end: 25 },
    { start: 30, end: 40 },
    { start: 100, end: 120 },
  ]);
  assert.deepEqual(input, snapshot);
  assert.deepEqual(mergeIntervals([]), []);
});

test('mergeIntervals: некорректный интервал — ошибка, а не тихое пропускание', () => {
  assert.throws(() => mergeIntervals([{ start: 10, end: 5 }]), RangeError);
  assert.throws(() => mergeIntervals([{ start: '10', end: 20 }]), TypeError);
});
