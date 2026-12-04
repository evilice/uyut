// Integration-проверки адаптера доставки (US-05/T-04): worker читает событие,
// delivery достаёт заявку из БД, клиент MAX получает текст, успех очищает
// payload; 429 остаётся retry, 401 уходит в dead с кодом max_config.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { claimOutboxBatch } from '../../../core/src/db/outbox.js';
import { withTransaction } from '../../../core/src/db/pool.js';
import { createMaxClient } from '../../src/client.js';
import { createMaxDelivery } from '../../src/delivery.js';
import { getOutboxQueueStats } from '../../../core/src/services/outbox.js';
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

function fakeMax(fetchImpl, { logger } = {}) {
  return createMaxClient(MAX_CONFIG, {
    fetchImpl,
    sleep: async () => {},
    ...(logger ? { logger } : {}),
  });
}

function captureLogger() {
  const lines = [];
  return {
    lines,
    log() {},
    warn(message) {
      lines.push(message);
    },
    error(message) {
      lines.push(message);
    },
  };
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

test('503: временная ошибка уходит в failed, payload сохраняется и повтор доставляет', async () => {
  await resetAndMigrate(pool);
  const request = await insertRequest();
  const eventId = await insertCreatedEvent(request.id, 'request.created:503');

  let calls = 0;
  const logger = captureLogger();
  const client = fakeMax(async () => {
    calls += 1;
    if (calls === 1) return new Response('{"code":"server_error"}', { status: 503 });
    return new Response('{"success":true}', { status: 200 });
  }, { logger });
  const deliver = createMaxDelivery({ pool, client, now: () => T0, logger });

  const first = await processOutboxBatch({
    pool,
    deliver,
    now: () => T0,
    retryBaseMs: 1000,
    retryMaxMs: 60000,
    random: () => 0.5,
    logger,
  });
  assert.equal(first.failed, 1);

  const failed = await loadEvent(eventId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.last_error, 'delivery');
  assert.notDeepEqual(failed.payload, {}, 'payload нужен для повторной доставки');

  const retryStats = await getOutboxQueueStats(pool, { now: T0 });
  assert.equal(retryStats.failed, 1);
  assert.equal(retryStats.dead, 0);
  assert.equal(retryStats.due, 0, 'событие ждёт backoff, а не крутится сразу');

  const second = await processOutboxBatch({
    pool,
    deliver,
    now: () => new Date(T0.getTime() + 1001),
    retryBaseMs: 1000,
    retryMaxMs: 60000,
    random: () => 0.5,
    logger,
  });
  assert.equal(second.sent, 1);

  const sent = await loadEvent(eventId);
  assert.equal(sent.status, 'sent');
  assert.deepEqual(sent.payload, {});
  assert.equal(sent.last_error, null);

  const logs = logger.lines.join('\n');
  for (const secret of ['Анна', '540-38-88', 'Хотим впервые', 'test-token', '-123456789012345']) {
    assert.equal(logs.includes(secret), false, `в логах не должно быть ${secret}`);
  }
});

test('403: постоянная ошибка доступа уходит в dead, payload сохраняется', async () => {
  await resetAndMigrate(pool);
  const request = await insertRequest();
  const eventId = await insertCreatedEvent(request.id, 'request.created:403');

  const client = fakeMax(async () => new Response('{"code":"forbidden"}', { status: 403 }));
  const deliver = createMaxDelivery({ pool, client, now: () => T0 });

  const summary = await processOutboxBatch({ pool, deliver, now: () => T0 });
  assert.equal(summary.dead, 1);

  const event = await loadEvent(eventId);
  assert.equal(event.status, 'dead');
  assert.equal(event.last_error, 'access');
  assert.notDeepEqual(event.payload, {});

  const stats = await getOutboxQueueStats(pool);
  assert.equal(stats.dead, 1);
  assert.equal(stats.failed, 0);
});

test('ошибка после доставки в том же процессе не создаёт второе сообщение', async () => {
  await resetAndMigrate(pool);
  const request = await insertRequest();
  const eventId = await insertCreatedEvent(request.id, 'request.created:crash');

  const calls = [];
  const client = fakeMax(async (url, init) => {
    calls.push({ url, init });
    return new Response('{"success":true}', { status: 200 });
  });
  const deliver = createMaxDelivery({ pool, client, now: () => T0 });

  // Worker отправил событие, но запись sent не удалась: строка осталась
  // pending с арендой, payload и dedupeKey не очищены.
  const [claimedEvent] = await withTransaction(pool, (transaction) =>
    claimOutboxBatch(transaction, { limit: 1, now: T0, leaseMs: 1000 }),
  );
  await deliver(claimedEvent);
  assert.equal(calls.length, 1);
  assert.equal((await loadEvent(eventId)).status, 'pending');

  // Тот же процесс после аренды повторяет событие: dedupe по dedupeKey
  // гасит повтор, worker фиксирует sent.
  const summary = await processOutboxBatch({
    pool,
    deliver,
    now: () => new Date(T0.getTime() + 1001),
  });
  assert.equal(summary.sent, 1);
  assert.equal(calls.length, 1, 'MAX не должен получить второе сообщение');

  const sent = await loadEvent(eventId);
  assert.equal(sent.status, 'sent');
  assert.equal(sent.attempts, 2);
  assert.deepEqual(sent.payload, {});
});

test('после рестарта delivery dedupe пуста — известный дубль TD-020', async () => {
  await resetAndMigrate(pool);
  const request = await insertRequest();
  const eventId = await insertCreatedEvent(request.id, 'request.created:restart');

  const firstCalls = [];
  const firstDelivery = createMaxDelivery({
    pool,
    client: fakeMax(async (url, init) => {
      firstCalls.push({ url, init });
      return new Response('{"success":true}', { status: 200 });
    }),
    now: () => T0,
  });

  const [claimedEvent] = await withTransaction(pool, (transaction) =>
    claimOutboxBatch(transaction, { limit: 1, now: T0, leaseMs: 1000 }),
  );
  await firstDelivery(claimedEvent);
  assert.equal(firstCalls.length, 1);

  // Новый процесс: карта dedupe пуста, событие ещё pending. Ретрай снова
  // вызывает MAX — это известное ограничение R1 (TD-020), а не регрессия
  // текущего теста. Durable-дедупликация появится с карточками US-07.
  const secondCalls = [];
  const restartedDelivery = createMaxDelivery({
    pool,
    client: fakeMax(async (url, init) => {
      secondCalls.push({ url, init });
      return new Response('{"success":true}', { status: 200 });
    }),
    now: () => T0,
  });
  const summary = await processOutboxBatch({
    pool,
    deliver: restartedDelivery,
    now: () => new Date(T0.getTime() + 1001),
  });

  assert.equal(summary.sent, 1);
  assert.equal(secondCalls.length, 1, 'после рестарта повтор снова уходит в MAX');
  const sent = await loadEvent(eventId);
  assert.equal(sent.status, 'sent');
  assert.equal(sent.attempts, 2);
});

test('два worker\'а одновременно не доставляют одно событие дважды', async () => {
  await resetAndMigrate(pool);
  const codes = ['t06_0', 't06_1', 't06_2', 't06_3', 't06_4', 't06_5'];
  for (const code of codes) {
    await pool.query(
      `INSERT INTO outbox_events
         (type, version, payload, next_attempt_at, dedupe_key, occurred_at)
       VALUES ('alert.raised', 1, $1::jsonb, $2, $3, $2)`,
      [
        JSON.stringify({ code, severity: 'warning' }),
        T0.toISOString(),
        `alert.raised:${code}`,
      ],
    );
  }

  const texts = [];
  function makeDelivery() {
    const client = fakeMax(async (url, init) => {
      texts.push(JSON.parse(init.body).text);
      return new Response('{"success":true}', { status: 200 });
    });
    return createMaxDelivery({ pool, client, now: () => T0 });
  }
  const deliveries = [makeDelivery(), makeDelivery()];

  let sent = 0;
  for (let round = 0; round < 4; round += 1) {
    const results = await Promise.all(
      deliveries.map((deliver) =>
        processOutboxBatch({ pool, deliver, limit: 3, now: () => T0 }),
      ),
    );
    sent += results.reduce((total, result) => total + result.sent, 0);
    if (results.every((result) => result.claimed === 0)) break;
  }

  assert.equal(sent, codes.length);
  const seen = texts.map((text) => text.match(/t06_\d+/)?.[0]).sort();
  assert.deepEqual(seen, codes, 'каждое событие доставлено ровно один раз');
});
