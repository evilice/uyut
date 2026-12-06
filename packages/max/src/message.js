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

// Алерты эксплуатации (US-23/T-05): код, уровень и действие. Каталог кодов —
// единственный источник текстов: worker (outbox alert.raised) и cron-скрипт
// deploy/alerts.sh (прямые отправки) рендерят одно и то же. Значения каталога —
// технические константы без ПДн; код и уровень экранируются как пользовательские.
// Подробный разбор каждого кода — docs/alerts-runbook.md.
export const ALERT_TEXTS = Object.freeze({
  app_unavailable: Object.freeze({
    summary: 'Приложение не отвечает — форма заявок недоступна.',
    action: 'docker compose ps app; docker compose logs --tail=50 app; перезапуск app.',
  }),
  db_unavailable: Object.freeze({
    summary: 'БД недоступна — заявки не сохраняются.',
    action: 'docker compose ps db; docker compose logs --tail=50 db; место на диске.',
  }),
  worker_stopped: Object.freeze({
    summary: 'Worker не пишет heartbeat — доставка в MAX остановлена.',
    action: 'docker compose ps worker; docker compose logs --tail=50 worker; перезапуск worker.',
  }),
  outbox_lag: Object.freeze({
    summary: 'Очередь outbox отстаёт — уведомления задерживаются.',
    action: 'worker:stats; ошибки MAX в логах worker; сеть до MAX.',
  }),
  outbox_dead: Object.freeze({
    summary: 'В dead-letter есть события — доставка не удалась после всех попыток.',
    action: 'worker:stats; разобрать last_error; worker:retry после исправления.',
  }),
  max_auth: Object.freeze({
    summary: 'MAX отвечает 401/403 — токен бота или права в чате сломаны.',
    action: 'max:check; обновить MAX_BOT_TOKEN/MAX_CHAT_ID; алерты идут в Telegram.',
  }),
  disk_full: Object.freeze({
    summary: 'Диск заполняется — записи БД и бэкапы под угрозой.',
    action: 'df -h; docker system df; старые бэкапы и логи; том PostgreSQL.',
  }),
  backup_failed: Object.freeze({
    summary: 'Последний бэкап завершился ошибкой.',
    action: 'cat last-status.json; /var/log/uyut-backup.log; запустить backup.sh вручную.',
  }),
  backup_old: Object.freeze({
    summary: 'Успешный бэкап старше суточного RPO — данные не защищены.',
    action: 'cron uyut-backup; диск; запустить backup.sh вручную.',
  }),
  restore_failed: Object.freeze({
    summary: 'Restore-test упал — бэкап не считается рабочим.',
    action: 'cat last-restore.json; /var/log/uyut-restore.log; restore-runbook.md.',
  }),
  restore_old: Object.freeze({
    summary: 'Проверка восстановления не выполнялась больше недели.',
    action: 'cron uyut-restore; запустить restore.sh вручную.',
  }),
  retention_failed: Object.freeze({
    summary: 'Retention-джоба завершилась ошибкой — сроки хранения не соблюдаются.',
    action: 'retention_state.error_code; /var/log/uyut-retention.log; retention-runbook.md.',
  }),
  retention_old: Object.freeze({
    summary: 'Retention-джоба не запускалась больше суток — сроки хранения не соблюдаются.',
    action: 'cron uyut-retention; docker compose logs worker; retention-runbook.md.',
  }),
  audit_write_errors: Object.freeze({
    summary: 'Ошибки записи аудита — заявки могли не сохраниться.',
    action: 'логи app (код ошибки); БД и диск; 5xx формы.',
  }),
});

const ALERT_RUNBOOK = 'Runbook: docs/alerts-runbook.md (VDS: /srv/uyut/docs/alerts-runbook.md)';

export function renderAlertRaised(payload = {}) {
  const code = String(payload.code ?? '');
  const known = Object.hasOwn(ALERT_TEXTS, code) ? ALERT_TEXTS[code] : null;
  return fitText(
    [
      `<b>⚠️ Алерт: ${esc(code)}</b>`,
      `Уровень: ${esc(payload.severity)}`,
      known ? known.summary : 'Технический алерт эксплуатации.',
      `Проверить: ${known ? known.action : 'см. runbook'}`,
      ALERT_RUNBOOK,
    ].join('\n'),
  );
}

// Восстановление после алерта: cron-скрипт шлёт напрямую (в outbox у
// alert.raised только warning/critical, информационного уровня нет).
export function renderAlertResolved(payload = {}) {
  const code = String(payload.code ?? '');
  return fitText(
    [
      `<b>✅ Восстановлено: ${esc(code)}</b>`,
      'Проблема больше не наблюдается.',
      ALERT_RUNBOOK,
    ].join('\n'),
  );
}
