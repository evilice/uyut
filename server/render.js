// Текст события feedback.created для канала MAX (B5).
// Порядок: заголовок, данные заявки, комментарий, пустая строка, контакты.
// Отправляется с format: html (max.js): заголовок жирный, пользовательские
// значения экранируются (& < >) и печатаются одной строкой.
// Логирование truncation делает app.js, не render.
import { nowInSaratov, formatDateRu } from './time.js';

const TYPE_LABELS = {
  booking: 'Запись на мастер-класс/курс',
  event: 'Заявка на мероприятие',
  certificate: 'Заявка на подарочный сертификат',
};

const TYPE_ICONS = {
  booking: '🎨',
  event: '🎉',
  certificate: '🎁',
};

const MAX_TEXT_LENGTH = 4000;

// Одна строка + экранирование html-спецсимволов пользовательского текста.
function esc(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function renderMaxMessage(data, { now = new Date() } = {}) {
  const { ymd } = nowInSaratov(now);
  const currentYear = ymd.split('-')[0];
  const type = data.formType;

  // Заголовок: тип заявки + тема (мастер-класс / формат / сумма).
  let subject = '';
  if (type === 'booking') {
    // Пусто — нужна помощь с выбором.
    subject = data.workshop ? esc(data.workshop) : 'нужна помощь с выбором';
  } else if (type === 'event') {
    subject = esc(data.format);
  } else if (type === 'certificate' && data.sum) {
    subject = `${esc(data.sum)} ₽`;
  }

  const lines = [
    `<b>${TYPE_ICONS[type]} ${TYPE_LABELS[type]}${subject ? `: ${subject}` : ''}</b>`,
  ];

  if (type === 'booking') {
    if (data.date) lines.push(`Желаемые дата и время: ${formatDateRu(data.date, currentYear)}`);
    if (data.people) lines.push(`Количество участников: ${esc(data.people)}`);
  } else if (type === 'event') {
    if (data.eventDate) lines.push(`Желаемая дата: ${formatDateRu(data.eventDate, currentYear)}`);
    if (data.guests) lines.push(`Количество гостей: ${esc(data.guests)}`);
    if (data.place) lines.push(`Место проведения: ${esc(data.place)}`);
  }

  if (data.comment) lines.push(`Комментарий: ${esc(data.comment)}`);

  // Пустая строка отделяет данные заявки от контактов.
  lines.push('');

  lines.push(`Имя: ${esc(data.name)}`);
  // Способ связи — метка строки контакта; печатается только выбранный канал.
  const contactValue = data.contact === 'E-mail' ? data.email : data.phone;
  lines.push(`${esc(data.contact)}: ${esc(contactValue)}`);

  let text = lines.join('\n');
  let truncated = false;
  if (text.length > MAX_TEXT_LENGTH) {
    text = `${text.slice(0, MAX_TEXT_LENGTH - 3)}…`;
    truncated = true;
  }
  return { text, truncated };
}