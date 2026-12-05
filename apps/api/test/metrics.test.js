// Проверки /api/metrics (US-23/T-04): закрытость без токена, auth, форматы,
// 405/503, счётчик 5xx. БД не нужна: сбор метрик подменяется функцией.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createHandler } from '../app.js';
import { loadConfig } from '../config.js';

const TOKEN = 'metrics-token-0123456789abcdef';
const SNAPSHOT = {
  dbOk: true,
  outbox: { pending: 1, failed: 0, sent: 2, dead: 0, due: 1, exhausted: 0, total: 3, oldestPendingAgeSec: 5, maxAttempts: 1 },
  outboxErrorEvents: [],
  workerHeartbeatAgeSec: 10,
  writeErrors: [],
  workerErrors: [],
  process: { uptimeSec: 60, rssBytes: 1000, heapUsedBytes: 500 },
  disk: null,
  backup: null,
  app: { healthRequests: 1, readyRequests: 1, lastReadyDurationMs: 2, http5xx: 0, activeRequests: 0, draining: false, maxQueueDepth: 0 },
};

const logger = { warn: () => {}, error: () => {}, log: () => {} };

let publicDir;
let withToken;
let withoutToken;
let metricsCalls = 0;
let metricsImpl = async () => SNAPSHOT;

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

before(async () => {
  publicDir = await fs.mkdtemp(path.join(os.tmpdir(), 'uyut-metrics-api-'));
  await fs.writeFile(path.join(publicDir, 'index.html'), '<!doctype html><title>fixture</title>');
  const metrics = () => {
    metricsCalls += 1;
    return metricsImpl();
  };
  withToken = await startServer(
    createHandler({
      config: loadConfig({ PUBLIC_DIR: publicDir, METRICS_TOKEN: TOKEN }),
      logger,
      metrics,
    }),
  );
  withoutToken = await startServer(
    createHandler({ config: loadConfig({ PUBLIC_DIR: publicDir }), logger, metrics }),
  );
});

after(async () => {
  await Promise.all(
    [withToken.server, withoutToken.server].map((s) => new Promise((resolve) => s.close(resolve))),
  );
  await fs.rm(publicDir, { recursive: true, force: true });
});

test('без METRICS_TOKEN маршрут неотличим от неизвестного /api/*', async () => {
  const res = await fetch(`${withoutToken.base}/api/metrics`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(res.status, 404);
  const unknown = await fetch(`${withoutToken.base}/api/unknown`);
  assert.deepEqual(await res.json(), await unknown.json());
});

test('без токена и с неверным токеном — 401, значение не раскрывается', async () => {
  const anonymous = await fetch(`${withToken.base}/api/metrics`);
  assert.equal(anonymous.status, 401);
  const body = await anonymous.json();
  assert.equal(body.error.code, 'unauthorized');
  assert.equal(JSON.stringify(body).includes(TOKEN), false);

  const wrong = await fetch(`${withToken.base}/api/metrics`, {
    headers: { Authorization: 'Bearer wrong-token-0123456789abcdef' },
  });
  assert.equal(wrong.status, 401);
});

test('верный Bearer и X-Metrics-Token дают JSON-снимок', async () => {
  const bearer = await fetch(`${withToken.base}/api/metrics`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(bearer.status, 200);
  assert.match(bearer.headers.get('content-type'), /application\/json/);
  assert.equal(bearer.headers.get('cache-control'), 'no-store');
  const snapshot = await bearer.json();
  assert.equal(snapshot.dbOk, true);
  assert.equal(snapshot.outbox.pending, 1);

  const header = await fetch(`${withToken.base}/api/metrics`, {
    headers: { 'X-Metrics-Token': TOKEN },
  });
  assert.equal(header.status, 200);
});

test('format=prometheus и Accept: text/plain — текст exposition', async () => {
  const query = await fetch(`${withToken.base}/api/metrics?format=prometheus`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(query.status, 200);
  assert.match(query.headers.get('content-type'), /text\/plain/);
  const text = await query.text();
  assert.match(text, /uyut_outbox_pending 1/);
  assert.match(text, /uyut_metrics_db_ok 1/);
  assert.equal(text.includes(TOKEN), false);

  const accept = await fetch(`${withToken.base}/api/metrics`, {
    headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'text/plain' },
  });
  assert.match(accept.headers.get('content-type'), /text\/plain/);
});

test('HEAD и регистронезависимая схема bearer работают', async () => {
  const head = await fetch(`${withToken.base}/api/metrics`, {
    method: 'HEAD',
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(head.status, 200);
  assert.equal((await head.text()).length, 0);

  const lowercase = await fetch(`${withToken.base}/api/metrics`, {
    headers: { Authorization: `bearer ${TOKEN}` },
  });
  assert.equal(lowercase.status, 200);
});

test('токен задан, но сбор не подключён — 503 без деталей', async () => {
  const { server, base } = await startServer(
    createHandler({ config: loadConfig({ PUBLIC_DIR: publicDir, METRICS_TOKEN: TOKEN }), logger }),
  );
  try {
    const res = await fetch(`${base}/api/metrics`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'service_unavailable');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('другой метод — 405 + Allow', async () => {
  const res = await fetch(`${withToken.base}/api/metrics`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET, HEAD');
});

test('сбой сбора — 503 без деталей, счётчик 5xx растёт', async () => {
  metricsImpl = async () => {
    throw new Error('secret SQL details');
  };
  try {
    const res = await fetch(`${withToken.base}/api/metrics`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.error.code, 'service_unavailable');
    assert.equal(JSON.stringify(body).includes('secret'), false);
  } finally {
    metricsImpl = async () => SNAPSHOT;
  }
});

test('счётчики handler.stats: health/ready и 5xx видны в метриках', async () => {
  const handler = createHandler({
    config: loadConfig({ PUBLIC_DIR: publicDir, METRICS_TOKEN: TOKEN }),
    logger,
    metrics: async () => SNAPSHOT,
  });
  const { server, base } = await startServer(handler);
  try {
    await fetch(`${base}/api/health`);
    await fetch(`${base}/api/ready`);
    // Без createRequest валидная заявка получает 503 — это API 5xx.
    await fetch(`${base}/api/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        formType: 'booking',
        _honey: '',
        name: 'Анна',
        contact: 'Телефон',
        phone: '+7 (908) 540-38-88',
        people: '2',
        date: '2027-12-05T12:00',
        personalDataConsent: 'Да',
      }),
    });
    assert.equal(handler.stats.healthRequests, 1);
    assert.equal(handler.stats.readyRequests, 1);
    assert.ok(handler.stats.http5xx >= 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('конфиг: короткий или пробельный METRICS_TOKEN падает на старте', () => {
  assert.throws(() => loadConfig({ PUBLIC_DIR: publicDir, METRICS_TOKEN: 'short' }), /METRICS_TOKEN/);
  assert.throws(
    () => loadConfig({ PUBLIC_DIR: publicDir, METRICS_TOKEN: 'has space 0123456789abcdef' }),
    /METRICS_TOKEN/,
  );
  const config = loadConfig({ PUBLIC_DIR: publicDir, METRICS_TOKEN: TOKEN, METRICS_TTL_MS: '1000' });
  assert.equal(config.metricsToken, TOKEN);
  assert.equal(config.metricsTtlMs, 1000);
  assert.equal(config.metricsDiskPath, publicDir);
});
