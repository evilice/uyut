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
  const localAsUtc = Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5]);
  if (!Number.isFinite(localAsUtc)) return null;

  let utc = localAsUtc - timeZoneOffsetMs(new Date(localAsUtc), timeZone);
  const adjusted = localAsUtc - timeZoneOffsetMs(new Date(utc), timeZone);
  if (adjusted !== utc) utc = adjusted;
  return new Date(utc).toISOString();
}

// Текущие локальные дата и время в Саратове — для сравнения строк формы.
export function nowInSaratov(now = new Date()) {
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
