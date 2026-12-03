import { test } from 'node:test';
import assert from 'node:assert/strict';

import { enqueueOutbox, getOutboxWriteErrors } from '../../src/db/outbox.js';
import { TRANSACTION } from '../../src/db/pool.js';

const REQUEST_ID = '11111111-1111-4111-8111-111111111111';

function event(overrides = {}) {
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
    occurredAt: new Date('2026-12-02T10:00:00Z'),
    ...overrides,
  };
}

function outboxRow(params) {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    type: params[0],
    version: params[1],
    payload: JSON.parse(params[2]),
    status: 'pending',
    attempts: 0,
    claim_seq: 0,
    next_attempt_at: new Date('2026-12-02T10:00:00Z'),
    last_error: null,
    dedupe_key: params[3],
    occurred_at: new Date(params[4]),
    created_at: new Date('2026-12-02T10:00:00Z'),
    sent_at: null,
  };
}

function fakeClient(rows = []) {
  const calls = [];
  return {
    calls,
    client: {
      [TRANSACTION]: true,
      async query(text, params) {
        calls.push({ text, params });
        return { rows };
      },
    },
  };
}

test('enqueueOutbox принимает только клиент из withTransaction', async () => {
  await assert.rejects(() => enqueueOutbox(null, event()), /клиент транзакции/);
  await assert.rejects(
    () => enqueueOutbox({ query() {} }, event()),
    /нужен клиент из withTransaction/,
  );
  await assert.rejects(
    () => enqueueOutbox({ [TRANSACTION]: false, query() {} }, event()),
    /нужен клиент из withTransaction/,
  );
  await assert.rejects(
    () => enqueueOutbox({ connect() {}, query() {} }, event()),
    /withTransaction/,
  );
});

test('enqueueOutbox вставляет нормализованное событие и возвращает его', async () => {
  const params = [];
  const { client, calls } = fakeClient();
  client.query = async (text, values) => {
    calls.push({ text, values });
    params.push(...values);
    return { rows: [outboxRow(values)] };
  };

  const result = await enqueueOutbox(client, event());

  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /INSERT INTO outbox_events/);
  assert.match(calls[0].text, /ON CONFLICT \(dedupe_key\) DO NOTHING/);
  assert.deepEqual(params, [
    'request.created',
    1,
    JSON.stringify({
      requestId: REQUEST_ID,
      status: 'new',
      source: 'site',
      formType: 'booking',
      serviceId: null,
      resourceId: null,
    }),
    `request.created:${REQUEST_ID}`,
    '2026-12-02T10:00:00.000Z',
  ]);
  assert.deepEqual(result, {
    id: '33333333-3333-4333-8333-333333333333',
    type: 'request.created',
    version: 1,
    payload: {
      requestId: REQUEST_ID,
      status: 'new',
      source: 'site',
      formType: 'booking',
      serviceId: null,
      resourceId: null,
    },
    status: 'pending',
    attempts: 0,
    claimSeq: 0,
    nextAttemptAt: '2026-12-02T10:00:00.000Z',
    lastError: null,
    dedupeKey: `request.created:${REQUEST_ID}`,
    occurredAt: '2026-12-02T10:00:00.000Z',
    createdAt: '2026-12-02T10:00:00.000Z',
    sentAt: null,
  });
});

test('повтор с тем же dedupe_key не создаёт событие', async () => {
  const { client } = fakeClient([]);
  assert.equal(await enqueueOutbox(client, event()), null);
});

test('невалидное событие не доходит до SQL', async () => {
  const { client, calls } = fakeClient();
  const before = getOutboxWriteErrors();
  await assert.rejects(
    () => enqueueOutbox(client, event({ payload: { ...event().payload, clientName: 'Анна' } })),
    /clientName не разрешено/,
  );
  assert.equal(calls.length, 0);
  assert.deepEqual(
    getOutboxWriteErrors(),
    before,
    'ошибка контракта — не ошибка записи',
  );
});

test('ошибки записи считаются по техническому коду, без SQL и ПДн', async () => {
  const { client } = fakeClient();
  client.query = async () => {
    const error = new Error('boom');
    error.code = '57014';
    throw error;
  };
  const count = (code) =>
    getOutboxWriteErrors().find((item) => item.code === code)?.errors ?? 0;
  const before = count('PG_57014');

  await assert.rejects(() => enqueueOutbox(client, event()), /Ошибка запроса к базе данных/);

  assert.equal(count('PG_57014'), before + 1);
  assert.ok(!JSON.stringify(getOutboxWriteErrors()).includes('boom'));
});
