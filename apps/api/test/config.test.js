// Проверки конфигурации: значения по умолчанию, диапазоны, секреты, int64.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.js';

const MAX_ENV = { MAX_BOT_TOKEN: 'test-token', MAX_CHAT_ID: '-123456789012345' };

test('значения по умолчанию', () => {
  const cfg = loadConfig({});
  assert.equal(cfg.port, 3000);
  assert.equal(cfg.host, '127.0.0.1');
  assert.equal(cfg.publicDir, process.cwd());
  assert.equal(cfg.nodeEnv, 'development');
  assert.equal(cfg.siteOrigin, '');
  assert.equal(cfg.maxMinIntervalMs, 600);
  assert.equal(cfg.maxQueueLimit, 20);
  assert.equal(cfg.maxQueueWaitMs, 10000);
  assert.equal(cfg.maxRequestTimeoutMs, 10000);
  assert.equal(cfg.trustProxy, false);
  assert.equal(cfg.rateLimitMax, 20);
  assert.equal(cfg.rateLimitWindowMs, 600000);
  assert.equal(cfg.maxConfigured, false);
});

test('полный валидный env', () => {
  const cfg = loadConfig({
    ...MAX_ENV,
    PORT: '8899',
    HOST: '0.0.0.0',
    PUBLIC_DIR: '/var/www/uyut/releases/abc',
    NODE_ENV: 'production',
    SITE_ORIGIN: 'https://uyutengels.ru/',
    MAX_MIN_INTERVAL_MS: '700',
    MAX_QUEUE_LIMIT: '5',
    MAX_QUEUE_WAIT_MS: '9000',
    MAX_REQUEST_TIMEOUT_MS: '12000',
    TRUST_PROXY: '1',
    RATE_LIMIT_MAX: '30',
    RATE_LIMIT_WINDOW_MS: '120000',
  });
  assert.equal(cfg.port, 8899);
  assert.equal(cfg.host, '0.0.0.0');
  assert.equal(cfg.publicDir, '/var/www/uyut/releases/abc');
  assert.equal(cfg.siteOrigin, 'https://uyutengels.ru');
  assert.equal(cfg.maxMinIntervalMs, 700);
  assert.equal(cfg.maxQueueLimit, 5);
  assert.equal(cfg.maxQueueWaitMs, 9000);
  assert.equal(cfg.maxRequestTimeoutMs, 12000);
  assert.equal(cfg.trustProxy, true);
  assert.equal(cfg.rateLimitMax, 30);
  assert.equal(cfg.rateLimitWindowMs, 120000);
  assert.equal(cfg.maxConfigured, true);
});

test('PORT: целое 1–65535', () => {
  assert.equal(loadConfig({ PORT: '1' }).port, 1);
  assert.equal(loadConfig({ PORT: '65535' }).port, 65535);
  for (const port of ['0', '65536', 'abc', '3.5', '']) {
    assert.throws(() => loadConfig({ PORT: port }), /PORT/);
  }
});

test('SITE_ORIGIN: сохраняется origin без пути и trailing slash', () => {
  assert.equal(loadConfig({ SITE_ORIGIN: 'https://uyutengels.ru/' }).siteOrigin, 'https://uyutengels.ru');
  assert.equal(loadConfig({ SITE_ORIGIN: 'https://uyutengels.ru/path?q=1' }).siteOrigin, 'https://uyutengels.ru');
  assert.throws(() => loadConfig({ SITE_ORIGIN: 'не url' }), /SITE_ORIGIN/);
});

test('production требует https и непустой SITE_ORIGIN', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'production' }), /SITE_ORIGIN/);
  assert.throws(() => loadConfig({ NODE_ENV: 'production', SITE_ORIGIN: 'http://uyutengels.ru' }), /https/);
  const cfg = loadConfig({ NODE_ENV: 'production', SITE_ORIGIN: 'https://uyutengels.ru' });
  assert.equal(cfg.siteOrigin, 'https://uyutengels.ru');
});

test('MAX_BOT_TOKEN: пустой — не настроено, перевод строки — ошибка старта', () => {
  assert.equal(loadConfig({ MAX_CHAT_ID: '1' }).maxConfigured, false);
  assert.equal(loadConfig({ MAX_BOT_TOKEN: '   ', MAX_CHAT_ID: '1' }).maxConfigured, false);
  assert.throws(() => loadConfig({ MAX_BOT_TOKEN: 'abc\ndef', MAX_CHAT_ID: '1' }), /MAX_BOT_TOKEN/);
  assert.throws(() => loadConfig({ MAX_BOT_TOKEN: 'abc\rdef', MAX_CHAT_ID: '1' }), /MAX_BOT_TOKEN/);
  assert.equal(loadConfig({ MAX_BOT_TOKEN: '  test-token  ', MAX_CHAT_ID: '1' }).maxToken, 'test-token');
});

test('MAX_CHAT_ID: строка int64 без потери точности', () => {
  const cfg = loadConfig({ MAX_BOT_TOKEN: 't', MAX_CHAT_ID: '-9223372036854775808' });
  assert.equal(cfg.maxChatId, '-9223372036854775808');
  assert.equal(typeof cfg.maxChatId, 'string');
  assert.equal(cfg.maxConfigured, true);
  assert.equal(loadConfig({ MAX_BOT_TOKEN: 't', MAX_CHAT_ID: '9223372036854775807' }).maxChatId, '9223372036854775807');
});

test('MAX_CHAT_ID: вне int64 — ошибка старта', () => {
  assert.throws(() => loadConfig({ MAX_BOT_TOKEN: 't', MAX_CHAT_ID: '9223372036854775808' }), /int64/);
  assert.throws(() => loadConfig({ MAX_BOT_TOKEN: 't', MAX_CHAT_ID: '-9223372036854775809' }), /int64/);
});

test('MAX_CHAT_ID: abc/пустой — maxConfigured false', () => {
  assert.equal(loadConfig({ MAX_BOT_TOKEN: 't', MAX_CHAT_ID: 'abc' }).maxConfigured, false);
  assert.equal(loadConfig({ MAX_BOT_TOKEN: 't', MAX_CHAT_ID: '' }).maxConfigured, false);
  assert.equal(loadConfig({ MAX_BOT_TOKEN: 't' }).maxConfigured, false);
});

test('таймауты: целые в диапазонах, сумма меньше 25 с', () => {
  for (const v of ['999', '15001', 'abc', '1.5']) {
    assert.throws(() => loadConfig({ MAX_QUEUE_WAIT_MS: v }), /MAX_QUEUE_WAIT_MS/);
  }
  for (const v of ['999', '20001', 'abc']) {
    assert.throws(() => loadConfig({ MAX_REQUEST_TIMEOUT_MS: v }), /MAX_REQUEST_TIMEOUT_MS/);
  }
  assert.throws(
    () => loadConfig({ MAX_QUEUE_WAIT_MS: '15000', MAX_REQUEST_TIMEOUT_MS: '10000' }),
    /25000/,
  );
  const cfg = loadConfig({ MAX_QUEUE_WAIT_MS: '14000', MAX_REQUEST_TIMEOUT_MS: '10000' });
  assert.equal(cfg.maxQueueWaitMs + cfg.maxRequestTimeoutMs, 24000);
});

test('MAX_MIN_INTERVAL_MS: целое не меньше 600', () => {
  assert.equal(loadConfig({ MAX_MIN_INTERVAL_MS: '600' }).maxMinIntervalMs, 600);
  for (const v of ['599', '0', 'abc', '600.5']) {
    assert.throws(() => loadConfig({ MAX_MIN_INTERVAL_MS: v }), /MAX_MIN_INTERVAL_MS/);
  }
});

test('MAX_QUEUE_LIMIT: целое 1–100', () => {
  for (const v of ['0', '101', 'abc']) {
    assert.throws(() => loadConfig({ MAX_QUEUE_LIMIT: v }), /MAX_QUEUE_LIMIT/);
  }
});

test('RATE_LIMIT_MAX: целое 1–100; RATE_LIMIT_WINDOW_MS: 60000–3600000', () => {
  for (const v of ['0', '101', 'abc']) {
    assert.throws(() => loadConfig({ RATE_LIMIT_MAX: v }), /RATE_LIMIT_MAX/);
  }
  for (const v of ['59999', '3600001', 'abc']) {
    assert.throws(() => loadConfig({ RATE_LIMIT_WINDOW_MS: v }), /RATE_LIMIT_WINDOW_MS/);
  }
});

test('TRUST_PROXY: только точное "1"', () => {
  assert.equal(loadConfig({ TRUST_PROXY: '1' }).trustProxy, true);
  assert.equal(loadConfig({ TRUST_PROXY: '0' }).trustProxy, false);
  assert.equal(loadConfig({ TRUST_PROXY: 'true' }).trustProxy, false);
});

test('.env.example не выглядит рабочим: maxConfigured === false', () => {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../.env.example');
  const env = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    env[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  const cfg = loadConfig(env);
  assert.equal(cfg.maxConfigured, false);
  assert.equal(cfg.maxToken, '');
  assert.equal(cfg.maxChatId, '');
});

test('MAX_MIN_INTERVAL_MS=100/500 → ошибка (минимум 600)', () => {
  assert.throws(() => loadConfig({ MAX_MIN_INTERVAL_MS: '100' }), /MAX_MIN_INTERVAL_MS/);
  assert.throws(() => loadConfig({ MAX_MIN_INTERVAL_MS: '500' }), /MAX_MIN_INTERVAL_MS/);
});

test('DATABASE_URL: пустой допустим, опечатка падает на старте без раскрытия значения (TD-023)', () => {
  assert.equal(loadConfig({}).databaseUrl, '');
  assert.equal(
    loadConfig({ DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/uyut' }).databaseUrl,
    'postgres://u:p@127.0.0.1:5432/uyut',
  );
  assert.equal(
    loadConfig({ DATABASE_URL: 'postgresql://u:p@db:5432/uyut' }).databaseUrl,
    'postgresql://u:p@db:5432/uyut',
  );
  for (const bad of [
    'postgres://u:p@host:notaport/db',
    'http://u:p@host/db',
    'не url',
    'postgres://',
  ]) {
    assert.throws(
      () => loadConfig({ DATABASE_URL: bad }),
      (err) => /DATABASE_URL/.test(err.message) && !err.message.includes(bad),
      `ошибка старта без раскрытия значения: ${bad}`,
    );
  }
});

test('APP_DATABASE_URL: роль приложения приоритетнее; в production обязательна (TD-006)', () => {
  const appUrl = 'postgres://uyut_app:secret@db:5432/uyut';
  const ownerUrl = 'postgres://uyut:secret@127.0.0.1:5432/uyut';

  assert.equal(loadConfig({ APP_DATABASE_URL: appUrl }).databaseUrl, appUrl);
  assert.equal(
    loadConfig({ APP_DATABASE_URL: appUrl, DATABASE_URL: ownerUrl }).databaseUrl,
    appUrl,
    'APP_DATABASE_URL должен перекрывать DATABASE_URL',
  );
  assert.throws(
    () => loadConfig({ NODE_ENV: 'production', SITE_ORIGIN: 'https://uyutengels.ru', DATABASE_URL: ownerUrl }),
    /APP_DATABASE_URL/,
    'production не должен молча подключаться владельцем схемы',
  );
  assert.equal(
    loadConfig({
      NODE_ENV: 'production',
      SITE_ORIGIN: 'https://uyutengels.ru',
      APP_DATABASE_URL: appUrl,
      DATABASE_URL: ownerUrl,
    }).databaseUrl,
    appUrl,
  );
  assert.throws(
    () =>
      loadConfig({
        NODE_ENV: 'production',
        SITE_ORIGIN: 'https://uyutengels.ru',
        APP_DATABASE_URL: ownerUrl,
      }),
    /uyut_app/,
    'APP_DATABASE_URL владельцем не должен проходить в production',
  );
  assert.throws(
    () =>
      loadConfig({
        NODE_ENV: 'production',
        SITE_ORIGIN: 'https://uyutengels.ru',
        APP_DATABASE_URL: 'postgres://uyut_app:secret@db:5432/uyut?user=uyut',
      }),
    /uyut_app/,
    'query-параметр user не должен подменять роль приложения',
  );
  assert.throws(
    () =>
      loadConfig({
        NODE_ENV: 'production',
        SITE_ORIGIN: 'https://uyutengels.ru',
        APP_DATABASE_URL:
          'postgres://uyut_app:secret@db:5432/uyut?user=uyut_app&user=uyut',
      }),
    /uyut_app/,
    'pg берёт последний user; проверяться должны все значения',
  );
  assert.throws(
    () =>
      loadConfig({
        NODE_ENV: 'production',
        SITE_ORIGIN: 'https://uyutengels.ru',
        APP_DATABASE_URL: 'postgres://uyut%zz_app:secret@db:5432/uyut',
      }),
    /APP_DATABASE_URL/,
    'некорректное кодирование не должно давать URIError',
  );
  // Статика и health работают без БД и в production.
  assert.equal(
    loadConfig({ NODE_ENV: 'production', SITE_ORIGIN: 'https://uyutengels.ru' }).databaseUrl,
    '',
  );
  assert.throws(
    () => loadConfig({ APP_DATABASE_URL: 'http://u:p@host/db' }),
    (err) => /APP_DATABASE_URL/.test(err.message) && !err.message.includes('http://u:p@host/db'),
  );
});

test('READY_*: значения по умолчанию и диапазоны (US-23/T-03)', () => {
  const cfg = loadConfig({});
  assert.equal(cfg.readyHeartbeatMaxAgeMs, 90000);
  assert.equal(cfg.readyOutboxMaxPending, 1000);
  assert.equal(cfg.readyOutboxMaxLagSec, 900);
  // 0 отключает проверку свежести worker (OUTBOX_HEARTBEAT_MS=0).
  assert.equal(loadConfig({ READY_HEARTBEAT_MAX_AGE_MS: '0' }).readyHeartbeatMaxAgeMs, 0);
  for (const v of ['-1', '3600001', 'abc']) {
    assert.throws(() => loadConfig({ READY_HEARTBEAT_MAX_AGE_MS: v }), /READY_HEARTBEAT_MAX_AGE_MS/);
  }
  for (const v of ['0', '1000001', 'abc']) {
    assert.throws(() => loadConfig({ READY_OUTBOX_MAX_PENDING: v }), /READY_OUTBOX_MAX_PENDING/);
  }
  for (const v of ['0', '86401', 'abc']) {
    assert.throws(() => loadConfig({ READY_OUTBOX_MAX_LAG_SEC: v }), /READY_OUTBOX_MAX_LAG_SEC/);
  }
});
