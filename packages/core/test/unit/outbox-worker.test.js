import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyOutboxError,
  normalizeOutboxErrorCode,
} from '../../src/domain/outbox-errors.js';
import { retryDelayMs } from '../../src/services/outbox-worker.js';

test('коды ошибок нормализуются без message и ПДн', () => {
  assert.equal(normalizeOutboxErrorCode({ code: 'ECONNRESET' }), 'econnreset');
  assert.equal(normalizeOutboxErrorCode({ code: 429 }), 'http_429');
  assert.equal(normalizeOutboxErrorCode({ status: 503 }), 'http_503');
  assert.equal(normalizeOutboxErrorCode({ name: 'MaxDeliveryError' }), 'maxdeliveryerror');
  assert.equal(normalizeOutboxErrorCode({ code: 'call 9085403888' }), 'unknown');
  assert.equal(normalizeOutboxErrorCode({ code: 'secretToken123' }), 'unknown');
  assert.equal(normalizeOutboxErrorCode(null), 'unknown');
});

test('классификация: 429/5xx/сеть — retry, 4xx — permanent', () => {
  assert.deepEqual(classifyOutboxError({ status: 429 }), {
    retryable: true,
    code: 'http_429',
  });
  assert.deepEqual(classifyOutboxError({ status: 500 }), {
    retryable: true,
    code: 'http_500',
  });
  assert.deepEqual(classifyOutboxError({ status: 401 }), {
    retryable: false,
    code: 'http_401',
  });
  assert.deepEqual(classifyOutboxError({ status: 403 }), {
    retryable: false,
    code: 'http_403',
  });
  assert.deepEqual(classifyOutboxError({ code: 'timeout' }), {
    retryable: true,
    code: 'timeout',
  });
  assert.deepEqual(classifyOutboxError({ code: 'payload' }), {
    retryable: false,
    code: 'payload',
  });
  assert.deepEqual(classifyOutboxError({ code: 'max_queue_full' }), {
    retryable: true,
    code: 'max_queue_full',
  });
});

test('HTTP-код в error.code классифицируется так же, как в status', () => {
  assert.deepEqual(classifyOutboxError({ code: 400 }), {
    retryable: false,
    code: 'http_400',
  });
  assert.deepEqual(classifyOutboxError({ code: 401 }), {
    retryable: false,
    code: 'http_401',
  });
  assert.deepEqual(classifyOutboxError({ code: 'http_403' }), {
    retryable: false,
    code: 'http_403',
  });
  assert.deepEqual(classifyOutboxError({ code: 'http_429' }), {
    retryable: true,
    code: 'http_429',
  });
  assert.deepEqual(classifyOutboxError({ code: 'http_503' }), {
    retryable: true,
    code: 'http_503',
  });
});

test('явный retryable адаптера главнее кода', () => {
  assert.deepEqual(classifyOutboxError({ code: 'delivery', retryable: false }), {
    retryable: false,
    code: 'delivery',
  });
  assert.deepEqual(classifyOutboxError({ code: 'http_401', retryable: true }), {
    retryable: true,
    code: 'http_401',
  });
});

test('MaxNotConfiguredError — постоянная ошибка конфигурации', () => {
  assert.deepEqual(classifyOutboxError({ name: 'MaxNotConfiguredError' }), {
    retryable: false,
    code: 'max_config',
  });
});

test('неизвестная ошибка считается временной, чтобы не терять событие', () => {
  assert.deepEqual(classifyOutboxError(new Error('boom')), {
    retryable: true,
    code: 'error',
  });
});

test('задержка растёт экспоненциально, ограничена и имеет jitter', () => {
  const options = { baseMs: 1000, maxMs: 300000, random: () => 0.5 };
  assert.equal(retryDelayMs(1, options), 1000);
  assert.equal(retryDelayMs(2, options), 2000);
  assert.equal(retryDelayMs(3, options), 4000);
  assert.equal(retryDelayMs(30, options), 300000);

  const low = retryDelayMs(1, { ...options, random: () => 0 });
  const high = retryDelayMs(1, { ...options, random: () => 1 });
  assert.equal(low, 800);
  assert.equal(high, 1200);
});

test('задержка проверяет аргументы', () => {
  assert.throws(() => retryDelayMs(0), /attempts/);
  assert.throws(() => retryDelayMs(1, { baseMs: 0 }), /baseMs/);
});
