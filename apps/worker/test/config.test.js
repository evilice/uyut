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

test('APP_DATABASE_URL: роль приложения приоритетнее; в production обязательна (TD-006)', () => {
  const appUrl = 'postgres://uyut_app:secret@db:5432/uyut';
  assert.equal(loadWorkerConfig({ APP_DATABASE_URL: appUrl }).databaseUrl, appUrl);
  assert.equal(
    loadWorkerConfig({ APP_DATABASE_URL: appUrl, DATABASE_URL: URL_OK }).databaseUrl,
    appUrl,
  );
  assert.throws(
    () => loadWorkerConfig({ NODE_ENV: 'production', DATABASE_URL: URL_OK }),
    /APP_DATABASE_URL/,
  );
  assert.equal(
    loadWorkerConfig({ NODE_ENV: 'production', APP_DATABASE_URL: appUrl }).databaseUrl,
    appUrl,
  );
  assert.throws(
    () =>
      loadWorkerConfig({
        NODE_ENV: 'production',
        APP_DATABASE_URL: 'postgres://uyut:secret@db:5432/uyut',
      }),
    /uyut_app/,
    'APP_DATABASE_URL владельцем не должен проходить в production',
  );
  assert.throws(
    () =>
      loadWorkerConfig({
        NODE_ENV: 'production',
        APP_DATABASE_URL: 'postgres://uyut_app:secret@db:5432/uyut?user=uyut',
      }),
    /uyut_app/,
    'query-параметр user не должен подменять роль приложения',
  );
  assert.throws(
    () =>
      loadWorkerConfig({
        NODE_ENV: 'production',
        APP_DATABASE_URL:
          'postgres://uyut_app:secret@db:5432/uyut?user=uyut_app&user=uyut',
      }),
    /uyut_app/,
    'pg берёт последний user; проверяться должны все значения',
  );
  assert.throws(
    () =>
      loadWorkerConfig({
        NODE_ENV: 'production',
        APP_DATABASE_URL: 'postgres://uyut%zz_app:secret@db:5432/uyut',
      }),
    /APP_DATABASE_URL/,
    'некорректное кодирование не должно давать URIError',
  );
  assert.throws(
    () => loadWorkerConfig({ APP_DATABASE_URL: 'http://u:p@host/db' }),
    (err) => /APP_DATABASE_URL/.test(err.message) && !err.message.includes('http://u:p@host/db'),
  );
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