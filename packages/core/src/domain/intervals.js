// Полуинтервалы [start, end) в epoch-ms (US-01/T-03).
//
// Моменты строго разбирает time.js: строка без зоны не является моментом.
// Интервалы не мутируются, а некорректная граница — ошибка, а не повод
// молча пропустить занятость.

import { parseInstant } from './time.js';

export { parseInstant };

function checkInterval(value, name) {
  if (!value || !Number.isFinite(value.start) || !Number.isFinite(value.end)) {
    throw new TypeError(`${name}: ожидается интервал { start, end } в epoch-ms`);
  }
  if (value.start >= value.end) {
    throw new RangeError(`${name}: start должен быть меньше end`);
  }
  return value;
}

export function interval(start, end) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    throw new TypeError('interval: границы должны быть epoch-ms');
  }
  if (start >= end) {
    throw new RangeError('interval: start должен быть меньше end');
  }
  return { start, end };
}

// Стык [10, 20) и [20, 30) пересечением не является.
export function intervalsOverlap(a, b) {
  checkInterval(a, 'intervalsOverlap');
  checkInterval(b, 'intervalsOverlap');
  return a.start < b.end && b.start < a.end;
}

// Вложенность включает равные границы: [10, 20) содержит [10, 20).
export function intervalContains(outer, inner) {
  checkInterval(outer, 'intervalContains');
  checkInterval(inner, 'intervalContains');
  return outer.start <= inner.start && inner.end <= outer.end;
}

// Сортировка по началу и слияние пересекающихся и стыкующихся интервалов.
export function mergeIntervals(intervals) {
  if (!Array.isArray(intervals)) {
    throw new TypeError('mergeIntervals: ожидается массив интервалов');
  }
  const sorted = intervals
    .map((value) => ({ ...checkInterval(value, 'mergeIntervals') }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const current of sorted) {
    const last = merged.at(-1);
    if (last && current.start <= last.end) {
      last.end = Math.max(last.end, current.end);
    } else {
      merged.push(current);
    }
  }
  return merged;
}
