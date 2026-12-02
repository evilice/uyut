// Integration-проверки контракта с PostgreSQL: нормализованное значение
// вставляется в requests, а honeypot и невалидные данные не дают строки.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CURRENT_CONSENT_VERSION,
  normalizeRequest,
} from '../src/domain/request-contract.js';
import { createTestPool, resetAndMigrate, withRollback } from './helpers/db.js';

const pool = createTestPool();
const NOW = new Date('2026-11-29T12:00:00Z');

after(async () => {
  await pool.end();
});

const booking = () => ({
  formType: 'booking',
  _honey: '',
  name: '  Анна  ',
  contact: 'Телефон',
  phone: '8 (908) 540-38-88',
  workshop: 'Гончарный круг',
  people: '2',
  date: '2026-12-05T12:00',
  comment: 'Хотим впервые',
  personalDataConsent: 'Да',
});

const normalize = (data) =>
  normalizeRequest(data, { now: NOW, consentVersion: CURRENT_CONSENT_VERSION });

async function insertValue(client, value) {
  const { rows } = await client.query(
    `INSERT INTO requests (
       source, form_type, client_name, contact_type, contact_value, comment,
       payload, consent_version, service_id, resource_id, desired_start_at,
       people, address, price_snapshot
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7::jsonb, $8, $9, $10, $11,
       $12, $13, $14
     )
     RETURNING *`,
    [
      value.source,
      value.formType,
      value.clientName,
      value.contactType,
      value.contactValue,
      value.comment,
      JSON.stringify(value.payload),
      value.consentVersion,
      value.serviceId,
      null,
      value.desiredStartAt,
      value.people,
      value.address,
      value.priceSnapshot,
    ],
  );
  return rows[0];
}

test('нормализованная заявка вставляется в requests', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    const result = normalize(booking());
    assert.equal(result.ok, true);
    const request = await insertValue(client, result.value);

    assert.equal(request.status, 'new');
    assert.equal(request.source, 'site');
    assert.equal(request.form_type, 'booking');
    assert.equal(request.client_name, 'Анна');
    assert.equal(request.contact_type, 'phone');
    assert.equal(request.contact_value, '+7 (908) 540-38-88');
    assert.equal(request.consent_version, CURRENT_CONSENT_VERSION);
    assert.equal(request.people, 2);
    assert.equal(request.desired_start_at.toISOString(), '2026-12-05T08:00:00.000Z');
    assert.deepEqual(request.payload, result.value.payload);
  });

  await withRollback(pool, async (client) => {
    const result = normalize({
      ...booking(),
      contact: 'E-mail',
      phone: undefined,
      email: '  Anna@Example.ORG  ',
    });
    assert.equal(result.ok, true);
    const request = await insertValue(client, result.value);
    assert.equal(request.contact_type, 'email');
    assert.equal(request.contact_value, 'anna@example.org');
    assert.equal('phone' in request.payload, false);
  });

  await withRollback(pool, async (client) => {
    const result = normalize({ ...booking(), name: 'A\u0000B', comment: 'x\u0000y' });
    assert.equal(result.ok, true);
    const request = await insertValue(client, result.value);
    assert.equal(request.client_name, 'AB');
    assert.equal(request.comment, 'xy');
    assert.deepEqual(request.payload, result.value.payload);
  });

  await withRollback(pool, async (client) => {
    const result = normalize({ ...booking(), name: 'A\uD800B', comment: 'x\uDC00y' });
    assert.equal(result.ok, true);
    const request = await insertValue(client, result.value);
    assert.equal(request.client_name, 'A\uFFFDB');
    assert.equal(request.comment, 'x\uFFFDy');
    assert.deepEqual(request.payload, result.value.payload);
  });
});

test('honeypot и невалидные данные не создают строку', async () => {
  await resetAndMigrate(pool);

  await withRollback(pool, async (client) => {
    const invalid = [
      { ...booking(), formType: 'question' },
      { ...booking(), name: '' },
      { ...booking(), phone: '123' },
      { ...booking(), contact: 'E-mail', email: 'bad@@example' },
      { ...booking(), date: '2026-12-05T12:15' },
      { ...booking(), people: '999' },
      { ...booking(), _honey: 'bot' },
    ];

    for (const data of invalid) {
      const result = normalize(data);
      // Если контракт ошибочно пропустит ввод, строка появится и проверка ниже
      // поймает это. Ошибка вставки тоже уронит тест.
      if (result.ok) await insertValue(client, result.value);
    }

    const { rows } = await client.query('SELECT count(*)::int AS count FROM requests');
    assert.equal(rows[0].count, 0);
  });
});
