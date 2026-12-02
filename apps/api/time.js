// Время мастерской — Europe/Saratov (UTC+4), независимо от TZ сервера.
// Сами правила зоны живут в packages/core; здесь — только их реэкспорт для
// HTTP-слоя и форматирование дат события MAX.
import { nowInSaratov } from '../../packages/core/src/domain/time.js';

export { nowInSaratov };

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
