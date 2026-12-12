// US-03/T-01: чистый расчёт доступных стартов. Композиция сетки и оценки
// старта из US-01/T-03: один и тот же вход даёт одинаковый результат в боте,
// мини-приложении и на сайте. Ни SQL, ни HTTP, ни системных часов.

import { evaluateStart, startGrid } from './booking-rules.js';
import { parseDateOnly } from './time.js';

// `resource` — контекст единственного ресурса R1: занятость и блокировки уже
// выбраны по ресурсу (US-03/T-02), существование и 404 проверяет сервис
// (US-03/T-03). Выбор «любой свободный ресурс» не реализуется.
export function getStartCandidates({
  date,
  service,
  resource,
  workingHours = [],
  blocks = [],
  busy = [],
  people = 1,
  now,
} = {}) {
  const day = parseDateOnly(date);
  if (!day) {
    throw new TypeError('getStartCandidates: date должен быть календарной датой YYYY-MM-DD');
  }
  return startGrid(day.ymd).map((start) => evaluateStart({
    start,
    service,
    workingHours,
    blocks,
    busy,
    people,
    now,
  }));
}