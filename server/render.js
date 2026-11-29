// Текст события feedback.created для канала MAX (B5).
// Только plain text без format: markdown/html; значения — одной строкой.
// Логирование truncation делает app.js, не render.
import { nowInSaratov, formatDateRu } from './time.js';

const TYPE_LABELS = {
  booking: 'Запись на мастер-класс/курс',
  event: 'Заявка на мероприятие',
  certificate: 'Заявка на подарочный сертификат',
};

const MAX_TEXT_LENGTH = 4000;

// Каждое значение — одной строкой.
function oneLine(value) {
  return String(value ?? '').replace(/\r?\n/g, ' ');
}

export function renderMaxMessage(data, { now = new Date() } = {}) {
  const { ymd, hm } = nowInSaratov(now);
  const [y, m, d] = ymd.split('-');
  const type = data.formType;

  const lines = [
    'Событие: feedback.created',
    `Новая заявка · ${TYPE_LABELS[type]}`,
    `Дата заявки: ${d}.${m}.${y} ${hm} (Europe/Saratov)`,
    '',
    `Имя: ${oneLine(data.name)}`,
    `Способ связи: ${oneLine(data.contact)}`,
  ];

  // Печатается только выбранный канал связи.
  if (data.contact === 'E-mail') {
    lines.push(`E-mail: ${oneLine(data.email)}`);
  } else {
    lines.push(`Телефон: ${oneLine(data.phone)}`);
  }

  if (type === 'booking') {
    // Мастер-класс печатается всегда; пусто — нужна помощь с выбором.
    lines.push(`Мастер-класс: ${data.workshop ? oneLine(data.workshop) : 'не выбран — нужна помощь'}`);
    if (data.people) lines.push(`Количество участников: ${oneLine(data.people)}`);
    if (data.date) lines.push(`Желаемые дата и время: ${formatDateRu(data.date)}`);
  } else if (type === 'event') {
    lines.push(`Формат мероприятия: ${oneLine(data.format)}`);
    if (data.guests) lines.push(`Количество гостей: ${oneLine(data.guests)}`);
    if (data.eventDate) lines.push(`Желаемая дата: ${formatDateRu(data.eventDate)}`);
    if (data.place) lines.push(`Место проведения: ${oneLine(data.place)}`);
  } else if (type === 'certificate') {
    if (data.sum) lines.push(`Сумма сертификата: ${oneLine(data.sum)}`);
  }

  if (data.comment) lines.push(`Комментарий: ${oneLine(data.comment)}`);
  lines.push('', 'Согласие на обработку персональных данных: получено.');

  let text = lines.join('\n');
  let truncated = false;
  if (text.length > MAX_TEXT_LENGTH) {
    text = `${text.slice(0, MAX_TEXT_LENGTH - 3)}…`;
    truncated = true;
  }
  return { text, truncated };
}