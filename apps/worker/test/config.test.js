// Конфигурация worker'а: обязательный DATABASE_URL, валидация на старте
// (TD-023), пороги outbox. Секреты в сообщениях не раскрываются.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadWorkerConfig } from '../config.js';

const URL_OK = 'postgres://uyut:secret-password@127.0.0.1:5432/uyut';

test('DATABASE_URL обязателен и валидируется на старте', () => {
  assert.throws(() => loadWorkerConfig({}), /DATABASE_URL/);
  assert.equal(loadWorkerConfig({ DATABASE_URL: URL_OK }).databaseUrl, URL_OK);
  assert.equal(
    loadWorkerConfig({ DATABASE_URL: 'postgresql://uyut:p@db:5432/uyut' }).databaseUrl,
    'postgresql://uyut:p@db:5432/uyut',
  );
  for (const bad of ['postgres://u:p@host:notaport/db', 'http://host/db', 'не url']) {
    assert.throws(
      () => loadWorkerConfig({ DATABASE_URL: bad }),
      (err) => /DATABASE_URL/.test(err.message) && !err.message.includes(bad),
    );
  }
});

test('значения по умолчанию outbox и heartbeat', () => {
  const cfg = loadWorkerConfig({ DATABASE_URL: URL_OK }, { includeMax: false });
  assert.equal(cfg.outbox.pollIntervalMs, 1000);
  assert.equal(cfg.outbox.batchSize, 20);
  assert.equal(cfg.outbox.leaseMs, 60000);
  assert.equal(cfg.outbox.maxAttempts, 8);
  assert.equal(cfg.outbox.retryBaseMs, 1000);
  assert.equal(cfg.outbox.retryMaxMs, 300000);
  assert.equal(cfg.outbox.heartbeatIntervalMs, 30000);
});

test('OUTBOX_HEARTBEAT_MS: 0 допустим (отключает heartbeat), отрицательный — нет', () => {
  assert.equal(
    loadWorkerConfig({ DATABASE_URL: URL_OK, OUTBOX_HEARTBEAT_MS: '0' }, { includeMax: false })
      .outbox.heartbeatIntervalMs,
    0,
  );
  assert.throws(
    () => loadWorkerConfig({ DATABASE_URL: URL_OK, OUTBOX_HEARTBEAT_MS: '-1' }),
    /OUTBOX_HEARTBEAT_MS/,
  );
});