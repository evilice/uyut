// Текст события для канала MAX (общий для API и worker).
// Порядок: заголовок, данные заявки, комментарий, пустая строка, контакты.
// Отправляется с format: html (client.js): заголовок жирный,
// пользовательские значения экранируются (& < >) и печатаются одной строкой.
// Логирование truncation делает вызывающий слой, не рендер.
import { nowInSaratov, formatDateRu } from '../../core/src/domain/time.js';
import { CONTACT_LABELS } from '../../core/src/domain/request-contract.js';
import { MAX_TEXT_LENGTH } from './constants.js';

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

  return fitText(lines.join('\n'));
}

function fitText(text) {
  if (text.length <= MAX_TEXT_LENGTH) return { text, truncated: false };
  return { text: `${text.slice(0, MAX_TEXT_LENGTH - 3)}…`, truncated: true };
}

// Заявка из БД → данные формы для renderMaxMessage. Сырые поля (мастер-класс,
// дата, формат, сумма) лежат в payload; контакт и имя дублируются в
// канонических колонках, поэтому они главнее payload. Контакты в outbox не
// хранятся — worker читает их по requestId.
export function requestToMaxMessageData(request) {
  const payload =
    request && request.payload && typeof request.payload === 'object' && !Array.isArray(request.payload)
      ? request.payload
      : {};
  // Каноническая колонка главнее сырого payload: она прошла нормализацию.
  const contact =
    CONTACT_LABELS[request?.contactType] ??
    (typeof payload.contact === 'string' && payload.contact.trim() !== ''
      ? payload.contact
      : '');
  const isEmail = request?.contactType === 'email';

  return {
    ...payload,
    formType: request?.formType,
    name: request?.clientName,
    contact,
    phone: isEmail ? '' : request?.contactValue,
    email: isEmail ? request?.contactValue : '',
    comment: request?.comment ?? '',
  };
}

// Событие request.created повторяет текущий формат уведомления формы.
export function renderRequestCreated(request, { now = new Date() } = {}) {
  return renderMaxMessage(requestToMaxMessageData(request), { now });
}

const STATUS_LABELS = Object.freeze({
  new: 'Новая',
  conflict: 'Конфликт',
  pending: 'В работе',
  confirmed: 'Подтверждена',
  declined: 'Отклонена',
  cancelled: 'Отменена',
  completed: 'Завершена',
  no_show: 'Не пришёл',
});

// Смена статуса до появления карточек US-07 — короткое служебное сообщение.
// Номер и статус безопасны, контакты и комментарий не дублируются.
export function renderRequestStatusChanged(request, payload = {}) {
  const label = STATUS_LABELS[payload.to] ?? String(payload.to ?? '');
  return fitText(`<b>Заявка № ${esc(request?.number)}</b>\nСтатус: ${esc(label)}`);
}

// Алерты эксплуатации (US-23): только технический код и уровень.
export function renderAlertRaised(payload = {}) {
  return fitText(
    `<b>⚠️ Алерт: ${esc(payload.code)}</b>\nУровень: ${esc(payload.severity)}`,
  );
}
