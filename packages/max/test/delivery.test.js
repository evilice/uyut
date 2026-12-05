// Проверки адаптера outbox → MAX: рендер request.* из БД, служебные события,
// in-memory dedupe по dedupeKey, постоянные ошибки и отсутствие ПДн в логах.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MaxAdapterError,
  createMaxDelivery,
} from '../src/delivery.js';

const NOW = new Date('2026-11-29T12:00:00Z');
const REQUEST_ID = '11111111-1111-4111-8111-111111111111';

const requestRow = {
  id: REQUEST_ID,
  number: '42',
  source: 'site',
  form_type: 'booking',
  status: 'new',
  client_name: 'Анна',
  contact_type: 'phone',
  contact_value: '+7 (908) 540-38-88',
  comment: 'Хотим впервые',
  payload: {
    formType: 'booking',
    name: 'Анна',
    contact: 'Телефон',
    phone: '+7 (908) 540-38-88',
    workshop: 'Гончарный круг',
    people: '2',
    date: '2026-12-05T12:00',
    comment: 'Хотим впервые',
  },
  consent_version: '2026-11-29',
  service_id: null,
  resource_id: null,
  desired_start_at: null,
  people: 2,
  address: null,
  price_snapshot: null,
  first_response_at: null,
  dedupe_hint: null,
  assigned_to: null,
  assigned_at: null,
  version: 1,
  created_at: NOW,
  updated_at: NOW,
};

function fakePool(row = requestRow) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: params?.[0] === row?.id ? [row] : [] };
    },
  };
}

function fakeClient() {
  const calls = [];
  return {
    calls,
    async send(text) {
      calls.push(text);
    },
  };
}

function captureLogger() {
  const lines = [];
  return {
    lines,
    warn: (msg) => lines.push(msg),
    error: (msg) => lines.push(msg),
    log: () => {},
  };
}

function createdEvent(overrides = {}) {
  return {
    type: 'request.created',
    version: 1,
    dedupeKey: `request.created:${REQUEST_ID}`,
    payload: {
      requestId: REQUEST_ID,
      status: 'new',
      source: 'site',
      formType: 'booking',
      serviceId: null,
      resourceId: null,
    },
    occurredAt: NOW.toISOString(),
    ...overrides,
  };
}

test('request.created рендерится из БД в текущий формат и уходит в MAX', async () => {
  const pool = fakePool();
  const client = fakeClient();
  const deliver = createMaxDelivery({ pool, client, now: () => NOW });

  await deliver(createdEvent());

  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0], [
    '<b>🎨 Запись на мастер-класс/курс: Гончарный круг</b>',
    'Желаемые дата и время: 05.12 (сб) 12:00',
    'Количество участников: 2',
    'Комментарий: Хотим впервые',
    '',
    'Имя: Анна',
    'Телефон: +7 (908) 540-38-88',
  ].join('\n'));
  assert.equal(pool.calls.length, 1);
  assert.deepEqual(pool.calls[0].params, [REQUEST_ID]);
});

test('контакт берётся из канонических колонок, если payload пуст', async () => {
  const row = { ...requestRow, payload: { formType: 'booking', workshop: 'Лепка' }, comment: null };
  const client = fakeClient();
  const deliver = createMaxDelivery({
    pool: fakePool(row),
    client,
    now: () => NOW,
  });

  await deliver(createdEvent({ dedupeKey: 'created:fallback' }));

  assert.ok(client.calls[0].includes('Имя: Анна'));
  assert.ok(client.calls[0].includes('Телефон: +7 (908) 540-38-88'));
});

test('повтор с тем же dedupeKey не создаёт второе сообщение', async () => {
  const client = fakeClient();
  const deliver = createMaxDelivery({
    pool: fakePool(),
    client,
    now: () => NOW,
  });

  const event = createdEvent();
  await deliver(event);
  await deliver(event);

  assert.equal(client.calls.length, 1);
});

test('одновременный повтор с тем же dedupeKey ждёт одну отправку', async () => {
  let release;
  const client = fakeClient();
  const originalSend = client.send;
  client.send = async (text) => {
    await new Promise((resolve) => {
      release = resolve;
    });
    return originalSend(text);
  };
  const deliver = createMaxDelivery({
    pool: fakePool(),
    client,
    now: () => NOW,
  });

  const event = createdEvent({ dedupeKey: 'created:concurrent' });
  const first = deliver(event);
  const second = deliver(event);
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all([first, second]);

  assert.equal(client.calls.length, 1);
});

test('dedupe-карта ограничена и вытесняет самый старый ключ', async () => {
  const client = fakeClient();
  const deliver = createMaxDelivery({
    pool: fakePool(),
    client,
    now: () => NOW,
    maxDedupeEntries: 1,
  });

  await deliver(createdEvent({ dedupeKey: 'created:a' }));
  await deliver(createdEvent({ dedupeKey: 'created:b' }));
  // Ключ a вытеснен, поэтому считается новым. Это осознанная граница:
  // риск описан в TD-020, ограничение не даёт карте расти бесконечно.
  await deliver(createdEvent({ dedupeKey: 'created:a' }));

  assert.equal(client.calls.length, 3);
});

test('ошибка доставки удаляет dedupeKey и следующий retry снова отправляет', async () => {
  const client = fakeClient();
  const originalSend = client.send;
  let attempts = 0;
  client.send = async (text) => {
    attempts += 1;
    if (attempts === 1) throw Object.assign(new Error('сбой'), { code: 'delivery', retryable: true });
    return originalSend(text);
  };
  const deliver = createMaxDelivery({
    pool: fakePool(),
    client,
    now: () => NOW,
  });

  const event = createdEvent({ dedupeKey: 'created:retry' });
  await assert.rejects(deliver(event), (error) => error.code === 'delivery');
  await deliver(event);
  assert.equal(attempts, 2);
  assert.equal(client.calls.length, 1);
});

test('исчезнувшая заявка — постоянная ошибка request_missing, MAX не вызывается', async () => {
  const client = fakeClient();
  const deliver = createMaxDelivery({
    pool: fakePool(),
    client,
    now: () => NOW,
  });

  await assert.rejects(
    deliver(createdEvent({ payload: { ...createdEvent().payload, requestId: '22222222-2222-4222-8222-222222222222' } })),
    (error) => error instanceof MaxAdapterError && error.code === 'request_missing' && error.retryable === false,
  );
  assert.equal(client.calls.length, 0);
});

test('status_changed и alert.raised дают короткий безопасный текст', async () => {
  const client = fakeClient();
  const deliver = createMaxDelivery({
    pool: fakePool(),
    client,
    now: () => NOW,
  });

  await deliver({
    ...createdEvent(),
    type: 'request.status_changed',
    dedupeKey: 'request.status_changed:42:2',
    payload: { requestId: REQUEST_ID, from: 'new', to: 'confirmed', version: 2 },
  });
  await deliver({
    ...createdEvent(),
    type: 'alert.raised',
    dedupeKey: 'alert.raised:backup_old',
    payload: { code: 'backup_old', severity: 'critical' },
  });

  assert.equal(client.calls[0], '<b>Заявка № 42</b>\nСтатус: Подтверждена');
  assert.equal(
    client.calls[1],
    '<b>⚠️ Алерт: backup_old</b>\nУровень: critical\n' +
      'Успешный бэкап старше суточного RPO — данные не защищены.\n' +
      'Проверить: cron uyut-backup; диск; запустить backup.sh вручную.\n' +
      'Runbook: docs/alerts-runbook.md (VDS: /srv/uyut/docs/alerts-runbook.md)',
  );
});

test('неизвестный тип — постоянная ошибка unsupported_type', async () => {
  const deliver = createMaxDelivery({
    pool: fakePool(),
    client: fakeClient(),
    now: () => NOW,
  });

  await assert.rejects(
    deliver({ ...createdEvent(), type: 'booking.created' }),
    (error) => error.code === 'unsupported_type' && error.retryable === false,
  );
});

test('некорректное событие не доходит до БД и MAX', async () => {
  const pool = fakePool();
  const deliver = createMaxDelivery({ pool, client: fakeClient(), now: () => NOW });

  await assert.rejects(
    deliver({ type: 'request.created', payload: null }),
    (error) => error.code === 'invalid_payload',
  );
  assert.equal(pool.calls.length, 0);
});

test('payload проверяется по каталогу до БД и MAX', async () => {
  const pool = fakePool();
  const client = fakeClient();
  const deliver = createMaxDelivery({ pool, client, now: () => NOW });
  const base = createdEvent();

  const invalid = [
    { ...base, payload: {} },
    { ...base, payload: { ...base.payload, requestId: 'abc' } },
    {
      ...base,
      type: 'request.status_changed',
      payload: { requestId: REQUEST_ID, from: 'new', version: 2 },
    },
    {
      ...base,
      type: 'alert.raised',
      payload: { code: 'backup_old' },
    },
  ];

  for (const event of invalid) {
    await assert.rejects(
      deliver(event),
      (error) => error.code === 'invalid_payload' && error.retryable === false,
    );
  }
  assert.equal(pool.calls.length, 0);
  assert.equal(client.calls.length, 0);
});

test('логи не содержат текст события, имя, телефон и e-mail', async () => {
  const logger = captureLogger();
  const row = { ...requestRow, comment: 'x'.repeat(5000) };
  const deliver = createMaxDelivery({
    pool: fakePool(row),
    client: fakeClient(),
    logger,
    now: () => NOW,
  });

  await deliver(createdEvent({ dedupeKey: 'created:long' }));

  assert.deepEqual(logger.lines, ['max.message_truncated']);
  for (const secret of ['Анна', '9085403888', '@', 'Гончарный']) {
    assert.equal(logger.lines.join('\n').includes(secret), false, secret);
  }
});
