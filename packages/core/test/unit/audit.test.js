import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  appendAudit,
  getAuditWriteErrors,
  hashAuditInput,
  maskContacts,
} from '../../src/db/audit.js';
import { TRANSACTION } from '../../src/db/pool.js';

// Клиент с transaction-контекстом: appendAudit принимает только такой.
function auditClient() {
  const calls = [];
  const client = {
    [TRANSACTION]: true,
    async query(text, params) {
      calls.push({ text, params });
      return {
        rows: [
          {
            id: '1',
            actor: params[0],
            source: params[1],
            action: params[2],
            entity_type: params[3],
            entity_id: params[4],
            before: params[5] === null ? null : JSON.parse(params[5]),
            after: params[6] === null ? null : JSON.parse(params[6]),
            channel: params[7],
            context: params[8] === null ? null : JSON.parse(params[8]),
            input_hash: params[9],
            confirmed_by: params[10],
            created_at: new Date('2026-12-02T10:00:00.000Z'),
          },
        ],
      };
    },
  };
  return { client, calls };
}

function baseEvent(overrides = {}) {
  return { source: 'system', action: 'update_service', entityType: 'service', ...overrides };
}

test('appendAudit принимает только клиент из withTransaction', async () => {
  await assert.rejects(() => appendAudit(null, {}), /клиент транзакции/);
  await assert.rejects(
    () => appendAudit({ query() {} }, baseEvent()),
    /нужен клиент из withTransaction/,
  );
  await assert.rejects(
    () => appendAudit({ [TRANSACTION]: false, query() {} }, baseEvent()),
    /нужен клиент из withTransaction/,
  );

  const poolLike = { connect() {}, query() {} };
  await assert.rejects(() => appendAudit(poolLike, baseEvent()), /withTransaction/);
});

test('appendAudit требует source из разрешённого набора', async () => {
  const { client } = auditClient();
  await assert.rejects(
    () => appendAudit(client, { source: 'web', action: 'x', entityType: 'service' }),
    /source должен быть одним из/,
  );
});

test('appendAudit требует непустые обязательные поля и технический action', async () => {
  const { client } = auditClient();
  await assert.rejects(
    () => appendAudit(client, baseEvent({ action: '' })),
    /action/,
  );
  await assert.rejects(
    () => appendAudit(client, baseEvent({ entityType: ' ' })),
    /entityType/,
  );
  await assert.rejects(
    () => appendAudit(client, baseEvent({ actor: '' })),
    /actor/,
  );
  await assert.rejects(
    () => appendAudit(client, baseEvent({ actor: 'Анна' })),
    /идентификатором\/ролью/,
  );
  await assert.rejects(
    () => appendAudit(client, baseEvent({ actor: '+7 908 540-38-88' })),
    /идентификатором\/ролью/,
  );
  await assert.rejects(
    () => appendAudit(client, baseEvent({ action: 'Обновил услугу' })),
    /техническим кодом/,
  );
  await assert.rejects(
    () => appendAudit(client, baseEvent({ entityId: 'anna@example.ru' })),
    /entityId/,
  );
});

test('appendAudit не принимает строку в before/after', async () => {
  const { client } = auditClient();
  await assert.rejects(
    () => appendAudit(client, baseEvent({ before: 'телефон клиента' })),
    /before должно быть объектом/,
  );
  await assert.rejects(
    () => appendAudit(client, baseEvent({ after: 'комментарий клиента' })),
    /after должно быть объектом/,
  );
});

test('appendAudit требует actor для несистемных источников', async () => {
  const { client } = auditClient();
  await assert.rejects(
    () => appendAudit(client, { source: 'admin_ui', action: 'x', entityType: 'service' }),
    /actor/,
  );
});

test('appendAudit отклоняет неизвестный entityType', async () => {
  const { client } = auditClient();
  await assert.rejects(
    () => appendAudit(client, baseEvent({ entityType: 'waitlist' })),
    /неизвестный entityType/,
  );
});

test('whitelist не пропускает неизвестные и ПДн-поля в before/after', async () => {
  const { client, calls } = auditClient();
  const forbidden = [
    { clientName: 'Анна' },
    { contactValue: '+7 (908) 540-38-88' },
    { comment: 'Хотим впервые' },
    { address: 'улица Ленина, 1' },
    { unknownField: 1 },
  ];

  for (const value of forbidden) {
    await assert.rejects(
      () =>
        appendAudit(
          client,
          baseEvent({
            entityType: 'request',
            action: 'request.update',
            before: value,
          }),
        ),
      /не разрешено для сущности request/,
    );
  }
  assert.equal(calls.length, 0, 'невалидное событие не доходит до INSERT');
});

test('whitelist принимает разрешённые поля и приводит snake_case к домену', async () => {
  const { client } = auditClient();
  const event = await appendAudit(
    client,
    baseEvent({
      before: { duration_min: 120 },
      after: { durationMin: 150, active: true },
    }),
  );

  assert.deepEqual(event.before, { durationMin: 120 });
  assert.deepEqual(event.after, { durationMin: 150, active: true });
});

test('whitelist принимает событие перехода статуса request.status_change', async () => {
  const { client } = auditClient();
  const event = await appendAudit(
    client,
    baseEvent({
      entityType: 'request',
      action: 'request.status_change',
      before: { status: 'new', version: 1 },
      after: { status: 'pending', version: 2 },
    }),
  );

  assert.deepEqual(event.before, { status: 'new', version: 1 });
  assert.deepEqual(event.after, { status: 'pending', version: 2 });
});

test('whitelist booking принимает id/status/version и отклоняет ПДн', async () => {
  const { client } = auditClient();
  const event = await appendAudit(
    client,
    baseEvent({
      entityType: 'booking',
      action: 'booking.anonymize',
      before: { id: 'dddddddd-dddd-dddd-dddd-dddddddddddd' },
      after: { id: 'dddddddd-dddd-dddd-dddd-dddddddddddd', status: 'completed', version: 2 },
    }),
  );
  assert.deepEqual(event.after, {
    id: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
    status: 'completed',
    version: 2,
  });

  const { client: badClient, calls } = auditClient();
  for (const value of [{ address: 'Маяковского 47а' }, { clientName: 'Анна' }, { unknown: 1 }]) {
    await assert.rejects(
      () =>
        appendAudit(
          badClient,
          baseEvent({ entityType: 'booking', action: 'booking.anonymize', after: value }),
        ),
      /не разрешено для сущности booking/,
    );
  }
  assert.equal(calls.length, 0, 'невалидное событие booking не доходит до INSERT');
});

test('маскирование телефона и e-mail выполняется до записи', async () => {
  const { client, calls } = auditClient();
  const event = await appendAudit(
    client,
    baseEvent({
      before: { title: 'Звонить +7 (908) 540-38-88' },
      after: { title: 'Почта anna@example.ru, тел. 8 908 540-38-88' },
    }),
  );

  assert.deepEqual(event.before, { title: 'Звонить +7 *** ** 88' });
  assert.deepEqual(event.after, {
    title: 'Почта a***@example.ru, тел. +7 *** ** 88',
  });

  const stored = calls[0].params[6];
  assert.ok(!stored.includes('540-38-88'), 'сырой телефон не записывается');
  assert.ok(!stored.includes('anna@'), 'сырой e-mail не записывается');
});

test('maskContacts маскирует все поддерживаемые контакты в свободном тексте', () => {
  assert.equal(maskContacts('+7 (908) 540-38-88'), '+7 *** ** 88');
  assert.equal(maskContacts('8 908 540-38-88'), '+7 *** ** 88');
  assert.equal(maskContacts('+1 555 123 4567'), '*** ** 67');
  assert.equal(maskContacts('anna@example.ru'), 'a***@example.ru');
  assert.equal(
    maskContacts('Анна: anna@example.ru, +7 908 540-38-88'),
    'Анна: a***@example.ru, +7 *** ** 88',
  );
  assert.equal(
    maskContacts('1587b70c-1118-4350-867d-cb567bd69f26'),
    '1587b70c-1118-4350-867d-cb567bd69f26',
    'UUID и hex-идентификаторы не маскируются как телефон',
  );
  assert.equal(
    maskContacts('1587b70c-1118-4350-867d-123456789012'),
    '1587b70c-1118-4350-867d-123456789012',
    'цифровой хвост UUID не считается телефоном',
  );
  assert.equal(maskContacts('+7 908 540–38–88'), '+7 *** ** 88');
  assert.equal(maskContacts('phone+79085403888'), 'phone+7 *** ** 88');
  assert.equal(
    maskContacts('deadbeefdeadbeef@example.ru'),
    'd***@example.ru',
    'hex-local-part e-mail маскируется, а не защищается как идентификатор',
  );
  assert.equal(
    maskContacts('1587b70c-1118-4350-867d-123456789012@example.ru'),
    '1***@example.ru',
    'UUID-local-part e-mail маскируется',
  );
  assert.equal(maskContacts('мастер-класс 12.12 в 14:00'), 'мастер-класс 12.12 в 14:00');
});

test('context принимает технические коды и отклоняет свободный текст и ПДн', async () => {
  const { client } = auditClient();
  const event = await appendAudit(
    client,
    baseEvent({
      source: 'ai',
      actor: 'admin-1',
      channel: 'max_text',
      inputHash: hashAuditInput('забронируй на 5 декабря'),
      context: {
        intent: 'create_request',
        tool: 'create_request',
        result: 'confirmed',
        request_id: '1587b70c-1118-4350-867d-123456789012',
      },
    }),
  );
  assert.deepEqual(event.context, {
    intent: 'create_request',
    tool: 'create_request',
    result: 'confirmed',
    request_id: '1587b70c-1118-4350-867d-123456789012',
  });

  for (const context of [
    { reason: 'Анна просила перезвонить' },
    { phone: '+7 908 540-38-88' },
    { phone: '79085403888' },
    { phone: 79085403888 },
    { email: 'anna@example.ru' },
    { tool: 'call +7 908 540-38-88' },
    { BadKey: 'ok' },
  ]) {
    await assert.rejects(
      () => appendAudit(client, baseEvent({ context })),
      /context|свободный текст/i,
    );
  }
});

test('inputHash обязателен для AI/текста и проверяется по формату', async () => {
  const { client } = auditClient();
  await assert.rejects(
    () => appendAudit(client, baseEvent({ source: 'ai', actor: 'admin-1', channel: 'max_text' })),
    /обязателен inputHash/,
  );
  await assert.rejects(
    () => appendAudit(client, baseEvent({ inputHash: 'not-a-hash' })),
    /sha256/,
  );

  const hash = hashAuditInput('сырой текст с телефоном +7 908 540-38-88');
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(hash, hashAuditInput('сырой текст с телефоном +7 908 540-38-88'));
  assert.notEqual(hash, hashAuditInput('другой текст'));

  const event = await appendAudit(
    client,
    baseEvent({ source: 'ai', actor: 'admin-1', channel: 'max_text', inputHash: hash }),
  );
  assert.equal(event.inputHash, hash);
  assert.equal(event.before, null, 'сырой ввод не попадает в снимки');
  assert.equal(event.after, null, 'сырой ввод не попадает в снимки');
});

test('channel и confirmed_by ограничены техническими значениями', async () => {
  const { client } = auditClient();
  await assert.rejects(
    () => appendAudit(client, baseEvent({ channel: 'web' })),
    /channel должен быть одним из/,
  );
  await assert.rejects(
    () => appendAudit(client, baseEvent({ confirmedBy: 'anna@example.ru' })),
    /confirmedBy/,
  );
  await assert.rejects(
    () => appendAudit(client, baseEvent({ confirmedBy: 'Анна' })),
    /confirmedBy/,
  );

  const event = await appendAudit(
    client,
    baseEvent({
      source: 'admin_ui',
      actor: 'owner',
      channel: 'admin_ui',
      confirmedBy: '11111111-1111-1111-1111-111111111111',
    }),
  );
  assert.equal(event.channel, 'admin_ui');
  assert.equal(event.confirmedBy, '11111111-1111-1111-1111-111111111111');
});

test('ошибки записи считаются по техническому коду, без SQL и ПДн (TD-015)', async () => {
  const { client } = auditClient();
  client.query = async () => {
    const error = new Error('boom');
    error.code = '57014';
    throw error;
  };
  const count = (code) =>
    getAuditWriteErrors().find((item) => item.code === code)?.errors ?? 0;
  const before = count('PG_57014');

  await assert.rejects(() => appendAudit(client, baseEvent()), /Ошибка запроса к базе данных/);

  assert.equal(count('PG_57014'), before + 1);
  assert.ok(!JSON.stringify(getAuditWriteErrors()).includes('boom'));
});
