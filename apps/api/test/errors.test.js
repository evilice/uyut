// Единый конверт ошибок API (TD-002): коды, статусы и отсутствие утечек.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DatabaseError, DatabaseUnavailableError } from '../../../packages/core/src/db/errors.js';
import { RequestContractError } from '../../../packages/core/src/domain/request-contract.js';
import { RequestServiceError } from '../../../packages/core/src/services/requests.js';
import { API_ERROR_MESSAGES, toApiError } from '../errors.js';

test('ошибка контракта → 422 с code/field', () => {
  const result = toApiError(new RequestContractError('phone_invalid', 'phone', 'Укажите телефон.'));
  assert.deepEqual(result, {
    status: 422,
    body: {
      error: { code: 'phone_invalid', message: 'Укажите телефон.', field: 'phone' },
    },
  });
});

test('доменная ошибка сервиса сохраняет свой статус', () => {
  const result = toApiError(
    new RequestServiceError('idempotency_conflict', 'Конфликт ключа.', {
      status: 409,
      field: 'Idempotency-Key',
    }),
  );
  assert.equal(result.status, 409);
  assert.deepEqual(result.body, {
    error: {
      code: 'idempotency_conflict',
      message: 'Конфликт ключа.',
      field: 'Idempotency-Key',
    },
  });
});

test('недоступная БД и прочие ошибки БД → 503 без деталей', () => {
  for (const error of [
    new DatabaseUnavailableError(),
    new DatabaseError('PG_23514', 'Ошибка запроса к базе данных.'),
  ]) {
    const result = toApiError(error);
    assert.equal(result.status, 503);
    assert.deepEqual(result.body, {
      error: {
        code: 'service_unavailable',
        message: API_ERROR_MESSAGES.serviceUnavailable,
      },
    });
  }
});

test('непредвиденная ошибка → 500 с фиксированным текстом', () => {
  const result = toApiError(new Error('секретный SQL и телефон клиента'));
  assert.deepEqual(result, {
    status: 500,
    body: { error: { code: 'internal', message: API_ERROR_MESSAGES.internal } },
  });
  assert.ok(!JSON.stringify(result.body).includes('секретный'));
});
