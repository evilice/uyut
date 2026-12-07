// Время мастерской — Europe/Saratov через IANA-зону, без фиксированного +4:
// правило должно переживать изменение зоны. Функции чистые и не читают
// системное время, кроме явно переданного `now`.

export const SARATOV_TIME_ZONE = 'Europe/Saratov';

const formatters = new Map();

function formatterFor(timeZone) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

function partsAt(date, timeZone) {
  const parts = formatterFor(timeZone).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value ?? '00';
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  };
}

function isCalendarDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

// 1 = понедельник … 7 = воскресенье, как в working_hours.day_of_week.
function isoWeekday(year, month, day) {
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return ((weekday + 6) % 7) + 1;
}

// Строгий разбор момента: Date, epoch-ms или ISO со смещением зоны. Строка
// без зоны (`2026-12-07T13:30`) зависит от TZ процесса, поэтому отклоняется.
// Календарь проверяется до Date.parse: иначе 30 февраля молча станет мартом.
const INSTANT_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/;

export function parseInstant(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== 'string') return null;
  const match = INSTANT_RE.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute, second = '00'] = match;
  if (!isCalendarDate(+year, +month, +day)) return null;
  if (+hour > 23 || +minute > 59 || +second > 59) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

// 'YYYY-MM-DD' → локальный день, его календарь и ISO-день недели.
export function parseDateOnly(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
  if (!match) return null;
  const year = +match[1];
  const month = +match[2];
  const day = +match[3];
  if (!isCalendarDate(year, month, day)) return null;
  return {
    ymd: `${match[1]}-${match[2]}-${match[3]}`,
    year,
    month,
    day,
    weekday: isoWeekday(year, month, day),
  };
}

// Смещение зоны в точке date: локальные компоненты, прочитанные как UTC,
// минус сам момент. Работает и для зон с переходом на летнее время.
function timeZoneOffsetMs(date, timeZone) {
  const parts = partsAt(date, timeZone);
  return (
    Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    ) - date.getTime()
  );
}

// 'YYYY-MM-DDTHH:mm' в заданной зоне → ISO UTC. null, если формат неверный.
// Повторное применение смещения закрывает случай, когда исходная оценка
// попала по другую сторону перехода на летнее время.
export function zonedDateTimeToUtc(value, timeZone = SARATOV_TIME_ZONE) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(value));
  if (!match) return null;
  if (!isCalendarDate(+match[1], +match[2], +match[3])) return null;
  if (+match[4] > 23 || +match[5] > 59) return null;

  const localAsUtc = Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5]);
  let utc = localAsUtc - timeZoneOffsetMs(new Date(localAsUtc), timeZone);
  const adjusted = localAsUtc - timeZoneOffsetMs(new Date(utc), timeZone);
  if (adjusted !== utc) utc = adjusted;
  return new Date(utc).toISOString();
}

// Локальные компоненты момента в зоне мастерской. Нужны для сетки стартов,
// рабочих часов и дня недели; результат не зависит от TZ процесса.
export function localDateTimeParts(value, timeZone = SARATOV_TIME_ZONE) {
  const ms = parseInstant(value);
  if (ms === null) return null;
  const parts = partsAt(new Date(ms), timeZone);
  const ymd = `${parts.year}-${parts.month}-${parts.day}`;
  return {
    ymd,
    hm: `${parts.hour}:${parts.minute}`,
    weekday: isoWeekday(Number(parts.year), Number(parts.month), Number(parts.day)),
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

// Границы локального дня в UTC: [00:00, 00:00 следующего дня). Переход через
// полночь и смену месяца считает календарь, а не прибавление 24 часов.
export function localDayBounds(value, timeZone = SARATOV_TIME_ZONE) {
  const day = parseDateOnly(value);
  if (!day) return null;
  const next = new Date(Date.UTC(day.year, day.month - 1, day.day + 1));
  const nextYmd = next.toISOString().slice(0, 10);
  const startsAt = zonedDateTimeToUtc(`${day.ymd}T00:00`, timeZone);
  const endsAt = zonedDateTimeToUtc(`${nextYmd}T00:00`, timeZone);
  return startsAt && endsAt ? { startsAt, endsAt } : null;
}

// 'HH:MM' или 'HH:MM:SS' (тип time PostgreSQL) → минуты суток.
export function parseTimeOfDay(value) {
  const match = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/.exec(String(value));
  if (!match) return null;
  const hour = +match[1];
  const minute = +match[2];
  const second = match[3] === undefined ? 0 : +match[3];
  if (hour > 23 || minute > 59 || second > 59) return null;
  return hour * 60 + minute;
}

export function formatTimeOfDay(minutes) {
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1439) {
    throw new RangeError('formatTimeOfDay: ожидаются минуты суток 0…1439');
  }
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

// Текущие локальные дата и время в Саратове — для сравнения строк формы.
// `now` обязателен: функция не читает системные часы.
export function nowInSaratov(now) {
  const parts = partsAt(now, SARATOV_TIME_ZONE);
  return {
    ymd: `${parts.year}-${parts.month}-${parts.day}`,
    hm: `${parts.hour}:${parts.minute}`,
  };
}

// 'YYYY-MM-DD' → 'DD.MM (дд)'; 'YYYY-MM-DDTHH:mm' → 'DD.MM (дд) HH:mm'.
// Год добавляется ('DD.MM.YYYY (дд)'), только если отличается от currentYear.
const WEEKDAYS = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

export function formatDateRu(value, currentYear) {
  const [date, time] = String(value).split('T');
  const [y, m, d] = date.split('-');
  const weekday = WEEKDAYS[new Date(Date.UTC(+y, +m - 1, +d)).getUTCDay()];
  const year = +y === +currentYear ? '' : `.${y}`;
  const base = `${d}.${m}${year} (${weekday})`;
  return time ? `${base} ${time}` : base;
}
