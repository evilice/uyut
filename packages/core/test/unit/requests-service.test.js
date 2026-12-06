// Unit-проверки сервиса заявок без БД: канонический хеш и проброс
// недоступности базы. Транзакции и ограничения проверяются в test:db.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveResourceReference } from '../../src/domain/request-contract.js';
import { createRequest, hashRequest } from '../../src/services/requests.js';

const INPUT = {
  source: 'site',
  formType: 'booking',
  clientName: 'Анна',
  contactType: 'phone',
  contactValue: '+7 (908) 540-38-88',
  desiredStartAt: null,
  people: 1,
  payload: {},
};

test('request_hash не зависит от порядка ключей и серверного разрешения ссылок', () => {
  assert.equal(
    hashRequest({ ...INPUT, payload: { a: 1, b: { c: 2, d: 3 } } }),
    hashRequest({ ...INPUT, payload: { b: { d: 3, c: 2 }, a: 1 } }),
  );
  assert.notEqual(
    hashRequest({ ...INPUT, clientName: 'Анна' }),
    hashRequest({ ...INPUT, clientName: 'Мария' }),
  );

  const base = { ...INPUT, serviceRef: 'Гончарный круг' };
  assert.equal(
    hashRequest({ ...base, serviceId: '11111111-1111-1111-1111-111111111111' }),
    hashRequest(base),
    'серверный serviceId не должен ломать повтор',
  );
  assert.notEqual(
    hashRequest({ ...base, payload: { name: 'Анна' } }),
    hashRequest({ ...base, payload: { name: 'Мария' } }),
    'подмена данных под тем же ключом должна отличаться',
  );

  // Старый формат (до US-24/T-01) включал версию согласия — нужен для
  // проверки ключей, созданных до выката.
  assert.notEqual(
    hashRequest(INPUT),
    hashRequest(INPUT, { consentVersion: '2026-11-29' }),
    'старый формат хеша отличается от нового',
  );
});

test('недоступная БД доходит как DB_UNAVAILABLE, а не сырая ошибка pg', async () => {
  const pool = {
    async connect() {
      const error = new Error('connect ECONNREFUSED 127.0.0.1:5432');
      error.code = 'ECONNREFUSED';
      throw error;
    },
  };

  await assert.rejects(
    () => createRequest(INPUT, { pool, idempotencyKey: 'k', now: new Date('2026-12-02T09:00:00Z') }),
    (error) => error.code === 'DB_UNAVAILABLE' && error.name === 'DatabaseUnavailableError',
  );
});

test('resolveResourceReference ищет по id/названию и не связывает неактивный ресурс', () => {
  const resources = [
    { id: 'r1', name: 'Зал', active: true },
    { id: 'r2', name: 'Склад', active: false },
  ];
  assert.deepEqual(resolveResourceReference('Зал', resources), { id: 'r1', name: 'Зал' });
  assert.deepEqual(resolveResourceReference('r1', resources), { id: 'r1', name: 'Зал' });
  assert.equal(resolveResourceReference('Склад', resources), null);
  assert.equal(resolveResourceReference('', resources), null);
  assert.equal(resolveResourceReference('Нет такого', resources), null);
});
