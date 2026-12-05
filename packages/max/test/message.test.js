// Проверки текста события: три режима, жирный заголовок с темой,
// порядок (дата → количество, комментарий, пустая строка, контакты),
// канал связи как метка контакта, пустой workshop, переносы и html-экранирование,
// день недели и год в дате, длина ≤4000, отсутствие чужих полей.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALERT_TEXTS,
  renderAlertRaised,
  renderAlertResolved,
  renderMaxMessage,
} from '../src/message.js';

// 12:00Z = 16:00 в Europe/Saratov; текущий год для дат — 2026.
const NOW = new Date('2026-11-29T12:00:00Z');
const render = (data) => renderMaxMessage(data, { now: NOW });

const booking = {
  formType: 'booking',
  name: 'Анна',
  contact: 'Телефон',
  phone: '+7 (908) 540-38-88',
  email: '',
  workshop: 'Гончарный круг',
  people: '2',
  date: '2026-12-05T12:00',
  comment: 'Хотим впервые',
  personalDataConsent: 'Да',
};

test('booking: точный текст, порядок строк, без служебных строк', () => {
  const { text, truncated } = render(booking);
  assert.equal(truncated, false);
  // 05.12.2026 — суббота; год совпадает с текущим → не печатается.
  assert.equal(text, [
    '<b>🎨 Запись на мастер-класс/курс: Гончарный круг</b>',
    'Желаемые дата и время: 05.12 (сб) 12:00',
    'Количество участников: 2',
    'Комментарий: Хотим впервые',
    '',
    'Имя: Анна',
    'Телефон: +7 (908) 540-38-88',
  ].join('\n'));
  for (const absent of ['Событие:', 'Новая заявка', 'Дата заявки', 'Способ связи', 'Согласие', 'Мастер-класс:']) {
    assert.equal(text.includes(absent), false, absent);
  }
  for (const foreign of ['Формат мероприятия', 'Количество гостей', 'Желаемая дата:', 'Место проведения', 'Сумма сертификата', 'E-mail:']) {
    assert.equal(text.includes(foreign), false);
  }
});

test('контакты идут последними и отделены пустой строкой', () => {
  const withComment = render(booking).text;
  assert.ok(withComment.includes('Комментарий: Хотим впервые\n\nИмя: Анна'));
  assert.ok(withComment.endsWith('Телефон: +7 (908) 540-38-88'));

  // Без комментария разделитель всё равно нужен.
  const withoutComment = render({ ...booking, comment: '' }).text;
  assert.ok(withoutComment.includes('Количество участников: 2\n\nИмя: Анна'));

  const certificate = render({
    formType: 'certificate',
    name: 'Анна',
    contact: 'Телефон',
    phone: '+7 (908) 540-38-88',
    email: '',
    sum: '5000',
    comment: '',
    personalDataConsent: 'Да',
  }).text;
  assert.ok(certificate.includes('5000 ₽</b>\n\nИмя: Анна'));
});

test('booking: пустой workshop → «нужна помощь с выбором» в заголовке, пустые строки не печатаются', () => {
  const { text } = render({ ...booking, workshop: '', people: '', date: '', comment: '' });
  assert.ok(text.startsWith('<b>🎨 Запись на мастер-класс/курс: нужна помощь с выбором</b>\n'));
  for (const absent of ['Количество участников', 'Желаемые дата и время', 'Комментарий']) {
    assert.equal(text.includes(absent), false);
  }
});

test('booking: дата следующего года — с годом и днём недели', () => {
  const { text } = render({ ...booking, date: '2027-12-05T12:00' });
  // 05.12.2027 — воскресенье.
  assert.ok(text.includes('Желаемые дата и время: 05.12.2027 (вс) 12:00'));
});

test('event: формат в заголовке, свои строки, без booking/certificate', () => {
  const { text } = render({
    formType: 'event',
    name: 'Пётр',
    contact: 'Telegram',
    phone: '+7 (908) 540-38-88',
    email: '',
    format: 'Детский день рождения',
    guests: '10',
    eventDate: '2026-12-05',
    place: 'Кафе «Уют»',
    comment: '',
    personalDataConsent: 'Да',
  });
  assert.equal(text, [
    '<b>🎉 Заявка на мероприятие: Детский день рождения</b>',
    'Желаемая дата: 05.12 (сб)',
    'Количество гостей: 10',
    'Место проведения: Кафе «Уют»',
    '',
    'Имя: Пётр',
    'Telegram: +7 (908) 540-38-88',
  ].join('\n'));
  for (const foreign of ['Мастер-класс', 'Количество участников', 'Желаемые дата и время', 'Сумма сертификата']) {
    assert.equal(text.includes(foreign), false);
  }
});

test('certificate: сумма в заголовке, без чужих строк', () => {
  const { text } = render({
    formType: 'certificate',
    name: 'Анна',
    contact: 'Телефон',
    phone: '+7 (908) 540-38-88',
    email: '',
    sum: '5000',
    comment: '',
    personalDataConsent: 'Да',
  });
  assert.equal(text, [
    '<b>🎁 Заявка на подарочный сертификат: 5000 ₽</b>',
    '',
    'Имя: Анна',
    'Телефон: +7 (908) 540-38-88',
  ].join('\n'));
  for (const foreign of ['Мастер-класс', 'Формат мероприятия', 'Количество', 'Сумма сертификата']) {
    assert.equal(text.includes(foreign), false);
  }
});

test('печатается только выбранный канал связи — как метка контакта', () => {
  const byEmail = render({ ...booking, contact: 'E-mail', phone: '', email: 'anna@example.org' });
  assert.ok(byEmail.text.includes('E-mail: anna@example.org'));
  assert.equal(byEmail.text.includes('Телефон:'), false);
  const byPhone = render(booking);
  assert.ok(byPhone.text.includes('Телефон:'));
  assert.equal(byPhone.text.includes('E-mail:'), false);
});

test('значения одной строкой; html-спецсимволы экранируются, markdown-символы — нет', () => {
  const { text } = render({
    ...booking,
    comment: 'строка1\nстрока2 <script>&',
    name: '*Анна*',
    workshop: '<b>&торт',
  });
  assert.ok(text.includes('Комментарий: строка1 строка2 &lt;script&gt;&amp;'));
  assert.ok(text.includes('Имя: *Анна*'));
  assert.ok(text.startsWith('<b>🎨 Запись на мастер-класс/курс: &lt;b&gt;&amp;торт</b>'));
  const lines = text.split('\n');
  assert.ok(lines.every((line) => !line.includes('\r')));
});

test('длина ≤4000 при лимитах контракта; принудительное обрезание', () => {
  const long = render({ ...booking, comment: 'я'.repeat(1500), name: 'я'.repeat(80), workshop: 'я'.repeat(120) });
  assert.ok(long.text.length <= 4000);
  assert.equal(long.truncated, false);
  const forced = render({ ...booking, comment: 'x'.repeat(5000) });
  assert.equal(forced.truncated, true);
  assert.equal(forced.text.length, 3998); // 3997 + «…» по лимиту 4000
  assert.ok(forced.text.endsWith('…'));
});

test('в тексте нет служебных данных', () => {
  const { text } = render(booking);
  for (const secret of ['127.0.0.1', 'Authorization', 'chat_id', 'User-Agent', 'http://', 'https://']) {
    assert.equal(text.includes(secret), false);
  }
});

// Алерты эксплуатации (US-23/T-05): actionable-текст из каталога кодов.

test('алерт: каждый код каталога рендерит код, уровень, суть, действие и runbook', () => {
  const codes = Object.keys(ALERT_TEXTS);
  assert.ok(codes.length >= 12, 'каталог покрывает алерты R1');
  for (const code of codes) {
    const { text, truncated } = renderAlertRaised({ code, severity: 'critical' });
    assert.equal(truncated, false, code);
    assert.ok(text.startsWith(`<b>⚠️ Алерт: ${code}</b>\nУровень: critical\n`), code);
    assert.ok(text.includes(ALERT_TEXTS[code].summary), code);
    assert.ok(text.includes(`Проверить: ${ALERT_TEXTS[code].action}`), code);
    assert.ok(text.includes('Runbook: docs/alerts-runbook.md'), code);
    assert.ok(text.length <= 4000, code);
  }
});

test('алерт: неизвестный код — безопасный общий текст, код экранируется', () => {
  const { text } = renderAlertRaised({ code: '<script>&x', severity: 'warning' });
  assert.ok(text.includes('&lt;script&gt;&amp;x'));
  assert.ok(!text.includes('<script>'));
  assert.ok(text.includes('Технический алерт эксплуатации.'));
  assert.ok(text.includes('Runbook: docs/alerts-runbook.md'));
  const empty = renderAlertRaised({});
  assert.ok(empty.text.includes('<b>⚠️ Алерт: </b>'));
});

test('алерт: в тексте нет ПДн, токенов и служебных данных', () => {
  for (const code of Object.keys(ALERT_TEXTS)) {
    const { text } = renderAlertRaised({ code, severity: 'warning' });
    for (const secret of ['Authorization', 'chat_id', 'Bearer', 'http://', 'https://', '+7', '@']) {
      assert.equal(text.includes(secret), false, `${code}: ${secret}`);
    }
  }
});

test('восстановление: код, отметка ✅ и runbook; неизвестный код экранируется', () => {
  const { text, truncated } = renderAlertResolved({ code: 'db_unavailable' });
  assert.equal(truncated, false);
  assert.ok(text.startsWith('<b>✅ Восстановлено: db_unavailable</b>'));
  assert.ok(text.includes('Проблема больше не наблюдается.'));
  assert.ok(text.includes('Runbook: docs/alerts-runbook.md'));
  const evil = renderAlertResolved({ code: '<b>&' });
  assert.ok(evil.text.includes('&lt;b&gt;&amp;'));
  assert.ok(!evil.text.includes('<b>&'));
});