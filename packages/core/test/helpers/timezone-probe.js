// Выводит набор результатов доменных правил для проверки под разными TZ.
// Запускается дочерним процессом из timezone-matrix.test.js; не является
// тестом сам по себе.
import { getStartCandidates } from '../../src/domain/availability.js';
import {
  evaluateStart,
  startGrid,
} from '../../src/domain/booking-rules.js';
import {
  formatDateRu,
  localDateTimeParts,
  localDayBounds,
  nowInSaratov,
  parseDateOnly,
  zonedDateTimeToUtc,
} from '../../src/domain/time.js';

const at = (hm, ymd = '2026-12-07') => zonedDateTimeToUtc(`${ymd}T${hm}`);
const service = {
  active: true,
  archivedAt: null,
  durationMin: 90,
  capacityMin: 1,
  capacityMax: 25,
  bufferBeforeMin: 30,
  bufferAfterMin: 30,
};
const workingHours = [{
  dayOfWeek: 1,
  opensAt: '11:00:00',
  closesAt: '18:00:00',
  active: true,
}];

const scenarios = [
  evaluateStart({
    start: at('13:30'),
    service,
    workingHours,
    blocks: [{ startsAt: at('14:00'), endsAt: at('15:00'), kind: 'repair' }],
    now: at('10:00'),
  }),
  evaluateStart({
    start: at('17:59'),
    service,
    workingHours,
    now: at('10:00'),
  }),
  evaluateStart({
    start: at('18:00'),
    service: { ...service, durationMin: 150, bufferBeforeMin: 0, bufferAfterMin: 0 },
    workingHours,
    now: at('10:00'),
  }),
];

const output = {
  availability: getStartCandidates({
    date: '2026-12-07',
    service,
    resource: { id: 'workshop' },
    workingHours,
    blocks: [{ startsAt: at('14:00'), endsAt: at('15:00'), kind: 'repair' }],
    busy: [{
      startsAt: at('14:00'),
      endsAt: at('16:00'),
      occupiedStartsAt: at('13:30'),
      occupiedEndsAt: at('16:30'),
    }],
    people: 2,
    now: at('10:00'),
  }),
  day: localDayBounds('2026-12-07'),
  date: parseDateOnly('2026-12-31'),
  grid: startGrid('2026-12-07'),
  local: localDateTimeParts('2026-12-07T09:30:00.000Z'),
  reverse: zonedDateTimeToUtc('2026-12-07T13:30'),
  now: nowInSaratov(new Date('2026-12-07T09:30:00.000Z')),
  formatted: formatDateRu('2026-12-07T13:30', 2026),
  scenarios,
};

process.stdout.write(JSON.stringify(output));
