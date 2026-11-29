// Проверки текста события B5: три режима, канал связи, пустой workshop,
// переносы, дата Saratov, длина ≤4000, отсутствие чужих полей.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMaxMessage } from '../render.js';

// 12:00Z = 16:00 в Europe/Saratov.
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

test('booking: все строки, дата Saratov, без чужих режимов', () => {
  const { text, truncated } = render(booking);
  assert.equal(truncated, false);
  assert.ok(text.startsWith('Событие: feedback.created\nНовая заявка · Запись на мастер-класс/курс\n'));
  assert.ok(text.includes('Дата заявки: 29.11.2026 16:00 (Europe/Saratov)'));
  assert.ok(text.includes('Имя: Анна'));
  assert.ok(text.includes('Способ связи: Телефон'));
  assert.ok(text.includes('Телефон: +7 (908) 540-38-88'));
  assert.ok(text.includes('Мастер-класс: Гончарный круг'));
  assert.ok(text.includes('Количество участников: 2'));
  assert.ok(text.includes('Желаемые дата и время: 05.12.2026 12:00'));
  assert.ok(text.includes('Комментарий: Хотим впервые'));
  assert.ok(text.endsWith('Согласие на обработку персональных данных: получено.'));
  for (const foreign of ['Формат мероприятия', 'Количество гостей', 'Желаемая дата:', 'Место проведения', 'Сумма сертификата', 'E-mail:']) {
    assert.equal(text.includes(foreign), false);
  }
});

test('booking: пустой workshop → «не выбран — нужна помощь», пустые строки не печатаются', () => {
  const { text } = render({ ...booking, workshop: '', people: '', date: '', comment: '' });
  assert.ok(text.includes('Мастер-класс: не выбран — нужна помощь'));
  for (const absent of ['Количество участников', 'Желаемые дата и время', 'Комментарий']) {
    assert.equal(text.includes(absent), false);
  }
});

test('event: свои строки, без booking/certificate', () => {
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
  assert.ok(text.includes('Новая заявка · Заявка на мероприятие'));
  assert.ok(text.includes('Формат мероприятия: Детский день рождения'));
  assert.ok(text.includes('Количество гостей: 10'));
  assert.ok(text.includes('Желаемая дата: 05.12.2026'));
  assert.ok(text.includes('Место проведения: Кафе «Уют»'));
  for (const foreign of ['Мастер-класс', 'Количество участников', 'Желаемые дата и время', 'Сумма сертификата']) {
    assert.equal(text.includes(foreign), false);
  }
});

test('certificate: сумма, без чужих строк', () => {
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
  assert.ok(text.includes('Новая заявка · Заявка на подарочный сертификат'));
  assert.ok(text.includes('Сумма сертификата: 5000'));
  for (const foreign of ['Мастер-класс', 'Формат мероприятия', 'Количество']) {
    assert.equal(text.includes(foreign), false);
  }
});

test('печатается только выбранный канал связи', () => {
  const byEmail = render({ ...booking, contact: 'E-mail', phone: '', email: 'anna@example.org' });
  assert.ok(byEmail.text.includes('E-mail: anna@example.org'));
  assert.equal(byEmail.text.includes('Телефон:'), false);
  const byPhone = render(booking);
  assert.ok(byPhone.text.includes('Телефон:'));
  assert.equal(byPhone.text.includes('E-mail:'), false);
});

test('значения одной строкой, markdown-символы не экранируются', () => {
  const { text } = render({ ...booking, comment: 'строка1\nстрока2', name: '*Анна*' });
  assert.ok(text.includes('Комментарий: строка1 строка2'));
  assert.ok(text.includes('Имя: *Анна*'));
  const lines = text.split('\n');
  assert.ok(lines.every((line) => !line.includes('\r')));
});

test('длина ≤4000 при лимитах контракта; принудительное обрезание', () => {
  const long = render({ ...booking, comment: 'я'.repeat(1500), name: 'я'.repeat(80), workshop: 'я'.repeat(120) });
  assert.ok(long.text.length <= 4000);
  assert.equal(long.truncated, false);
  const forced = render({ ...booking, comment: 'x'.repeat(5000) });
  assert.equal(forced.truncated, true);
  assert.equal(forced.text.length, 3998); // 3997 + «…» по B5.7
  assert.ok(forced.text.endsWith('…'));
});

test('в тексте нет служебных данных', () => {
  const { text } = render(booking);
  for (const secret of ['127.0.0.1', 'Authorization', 'chat_id', 'User-Agent', 'http://', 'https://']) {
    assert.equal(text.includes(secret), false);
  }
});