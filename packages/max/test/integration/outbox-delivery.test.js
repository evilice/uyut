// Integration-проверки адаптера доставки (US-05/T-04): worker читает событие,
// delivery достаёт заявку из БД, клиент MAX получает текст, успех очищает
// payload; 429 остаётся retry, 401 уходит в dead с кодом max_config.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { createMaxClient } from '../../src/client.js';
import { createMaxDelivery } from '../../src/delivery.js';
import { processOutboxBatch } from '../../../core/src/services/outbox-worker.js';
import { createTestPool, resetAndMigrate } from '../../../core/test/helpers/db.js';

const pool = createTestPool();
const T0 = new Date('2026-12-02T10:00:00Z');

const MAX_CONFIG = {
  maxConfigured: true,
  maxToken: 'test-token',
  maxChatId: '-123456789012345',
  maxMinIntervalMs: 600,
  maxQueueLimit: 20,
  maxQueueWaitMs: 10000,
  maxRequestTimeoutMs: 10000,
};

after(async () => {
  await pool.end();
});

async function insertRequest() {
  const { rows } = await pool.query(
    `INSERT INTO requests (
       source, form_type, status, client_name, contact_type, contact_value,
       comment, payload, consent_version
     ) VALUES ('site', 'booking', 'new', 'Анна', 'phone', '+7 (908) 540-38-88',
       'Хотим впервые', $1::jsonb, '2026-11-29')
     RETURNING id, number`,
    [JSON.stringify({
      formType: 'booking',
      name: 'Анна',
      contact: 'Телефон',
      phone: '+7 (908) 540-38-88',
      workshop: 'Гончарный круг',
      people: '2',
      date: '2026-12-05T12:00',
      comment: 'Хотим впервые',
    })],
  );
  return rows[0];
}

async function insertCreatedEvent(requestId, key = 'request.created:delivery') {
  const { rows } = await pool.query(
    `INSERT INTO outbox_events
       (type, version, payload, next_attempt_at, dedupe_key, occurred_at)
     VALUES ('request.created', 1, $1::jsonb, $2, $3, $2)
     RETURNING id`,
    [
      JSON.stringify({
        requestId,
        status: 'new',
        source: 'site',
        formType: 'booking',
        serviceId: null,
        resourceId: null,
      }),
      T0.toISOString(),
      key,
    ],
  );
  return rows[0].id;
}

async function loadEvent(id) {
  const { rows } = await pool.query('SELECT * FROM outbox_events WHERE id = $1', [id]);
  return rows[0];
}

function fakeMax(fetchImpl) {
  return createMaxClient(MAX_CONFIG, {
    fetchImpl,
    sleep: async () => {},
  });
}

test('worker + delivery: событие читает заявку из БД и уходит в MAX', async () => {
  await resetAndMigrate(pool);
  const request = await insertRequest();
  const eventId = await insertCreatedEvent(request.id, 'request.created:ok');

  const calls = [];
  const client = fakeMax(async (url, init) => {
    calls.push({ url, init });
    return new Response('{"success":true}', { status: 200 });
  });
  const deliver = createMaxDelivery({ pool, client, now: () => T0 });

  const summary = await processOutboxBatch({
    pool,
    deliver,
    now: () => T0,
  });

  assert.equal(summary.sent, 1);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.includes('/messages?chat_id=-123456789012345'));
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.format, 'html');
  assert.ok(body.text.includes('<b>🎨 Запись на мастер-класс/курс: Гончарный круг</b>'));
  assert.ok(body.text.includes('Имя: Анна'));
  assert.ok(body.text.includes('Телефон: +7 (908) 540-38-88'));
  assert.equal(calls[0].url.includes('test-token'), false);
  assert.equal(calls[0].init.headers.Authorization, 'test-token');

  const event = await loadEvent(eventId);
  assert.equal(event.status, 'sent');
  assert.deepEqual(event.payload, {});
  assert.equal(event.last_error, null);
});

test('429: событие остаётся в outbox и доставляется после backoff', async () => {
  await resetAndMigrate(pool);
  const request = await insertRequest();
  const eventId = await insertCreatedEvent(request.id, 'request.created:429');

  let calls = 0;
  const client = fakeMax(async () => {
    calls += 1;
    if (calls === 1) return new Response('{"code":"too.many.requests"}', { status: 429 });
    return new Response('{"success":true}', { status: 200 });
  });
  const deliver = createMaxDelivery({ pool, client, now: () => T0 });

  const first = await processOutboxBatch({
    pool,
    deliver,
    now: () => T0,
    retryBaseMs: 1000,
    retryMaxMs: 60000,
    random: () => 0.5,
  });
  assert.equal(first.failed, 1);

  const failed = await loadEvent(eventId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.last_error, 'delivery');
  assert.equal(failed.attempts, 1);
  assert.notDeepEqual(failed.payload, {});
  assert.equal(calls, 1);

  // Событие снова готово после backoff и доставляется со второй попытки.
  const second = await processOutboxBatch({
    pool,
    deliver,
    now: () => new Date(T0.getTime() + 1001),
    retryBaseMs: 1000,
    retryMaxMs: 60000,
    random: () => 0.5,
  });
  assert.equal(second.sent, 1);
  assert.equal(calls, 2);

  const sent = await loadEvent(eventId);
  assert.equal(sent.status, 'sent');
  assert.equal(sent.attempts, 2);
  assert.deepEqual(sent.payload, {});
});

test('timeout: запрос к MAX отменяется, событие остаётся на retry', async () => {
  await resetAndMigrate(pool);
  const request = await insertRequest();
  const eventId = await insertCreatedEvent(request.id, 'request.created:timeout');

  const client = createMaxClient(MAX_CONFIG, {
    timeoutMs: 20,
    sleep: async () => {},
    fetchImpl: async (url, init) =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      }),
  });
  const deliver = createMaxDelivery({ pool, client, now: () => T0 });

  const summary = await processOutboxBatch({
    pool,
    deliver,
    now: () => T0,
  });
  assert.equal(summary.failed, 1);

  const event = await loadEvent(eventId);
  assert.equal(event.status, 'failed');
  assert.equal(event.last_error, 'delivery');
  assert.notDeepEqual(event.payload, {});
});

test('401: постоянная ошибка конфигурации уходит в dead, payload сохраняется', async () => {
  await resetAndMigrate(pool);
  const request = await insertRequest();
  const eventId = await insertCreatedEvent(request.id, 'request.created:401');

  const client = fakeMax(async () => new Response('{"code":"unauthorized"}', { status: 401 }));
  const deliver = createMaxDelivery({ pool, client, now: () => T0 });

  const summary = await processOutboxBatch({
    pool,
    deliver,
    now: () => T0,
  });
  assert.equal(summary.dead, 1);

  const event = await loadEvent(eventId);
  assert.equal(event.status, 'dead');
  assert.equal(event.last_error, 'max_config');
  assert.equal(event.attempts, 1);
  assert.notDeepEqual(event.payload, {});
});
