// Время мастерской — Europe/Saratov (UTC+4), независимо от TZ сервера.
// Сравнение дат в validate.js идёт строками, поэтому части берутся из Intl.

export function nowInSaratov(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Saratov',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type).value;
  return {
    ymd: `${get('year')}-${get('month')}-${get('day')}`,
    hm: `${get('hour')}:${get('minute')}`,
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
