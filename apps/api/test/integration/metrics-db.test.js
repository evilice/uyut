// Integration-проверки /api/metrics (US-23/T-04): живой HTTP + PostgreSQL.
// Числа очереди видны через endpoint, недоступная БД не роняет сбор,
// строка подключения и ПДн в ответ не попадают. Запуск: npm run test:db.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { createHandler } from '../../app.js';
import { loadConfig } from '../../config.js';
import { enqueueOutbox } from '../../../../packages/core/src/db/outbox.js';
import { createPool, withTransaction } from '../../../../packages/core/src/db/pool.js';
import { collectMetrics } from '../../../../packages/core/src/services/metrics.js';
import { createTestPool, resetAndMigrate } from '../../../../packages/core/test/helpers/db.js';

const TOKEN = 'metrics-token-0123456789abcdef';
const config = loadConfig({ PUBLIC_DIR: process.cwd(), METRICS_TOKEN: TOKEN });
const logger = { warn: () => {}, error: () => {}, log: () => {} };
const AUTH = { Authorization: `Bearer ${TOKEN}` };

let pool;
let server;
let base;
let downServer;
let downBase;

async function startServer(handler) {
  const httpServer = http.createServer(handler);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  return { server: httpServer, base: `http://127.0.0.1:${httpServer.address().port}` };
}

function sampleEvent(suffix) {
  return {
    type: 'request.created',
    version: 1,
    dedupeKey: `request.created:22222222-2222-4222-8222-222222222222:${suffix}`,
    payload: {
      requestId: '22222222-2222-4222-8222-222222222222',
      status: 'new',
      source: 'site',
      formType: 'booking',
      serviceId: null,
      resourceId: null,
    },
    occurredAt: new Date(),
  };
}

before(async () => {
  pool = createTestPool();
  await resetAndMigrate(pool);
  ({ server, base } = await startServer(
    createHandler({ config, logger, metrics: () => collectMetrics(pool) }),
  ));

  const downPool = createPool({
    connectionString: 'postgres://uyut:uyut@127.0.0.1:1/uyut_test',
    connectionTimeoutMillis: 2000,
    onError: () => {},
  });
  ({ server: downServer, base: downBase } = await startServer(
    createHandler({ config, logger, metrics: () => collectMetrics(downPool) }),
  ));
});

beforeEach(async () => {
  await resetAndMigrate(pool);
});

after(async () => {
  await Promise.all(
    [server, downServer].map((s) => new Promise((resolve) => s.close(resolve))),
  );
  await pool.end();
});

test('metrics: токен + живая БД → 200, числа очереди совпадают с БД', async () => {
  await withTransaction(pool, (client) => enqueueOutbox(client, sampleEvent(1)));
  await withTransaction(pool, (client) => enqueueOutbox(client, sampleEvent(2)));

  const res = await fetch(`${base}/api/metrics`, { headers: AUTH });
  assert.equal(res.status, 200);
  const snapshot = await res.json();
  assert.equal(snapshot.dbOk, true);
  assert.equal(snapshot.outbox.pending, 2);
  assert.equal(snapshot.outbox.sent, 0);

  const prom = await fetch(`${base}/api/metrics?format=prometheus`, { headers: AUTH });
  assert.equal(prom.status, 200);
  const text = await prom.text();
  assert.match(text, /uyut_outbox_pending 2/);
  assert.match(text, /uyut_metrics_db_ok 1/);
});

test('metrics: без токена — 401 даже с живой БД', async () => {
  const res = await fetch(`${base}/api/metrics`);
  assert.equal(res.status, 401);
});

test('metrics: БД недоступна → 200 dbOk false, без строки подключения', async () => {
  const res = await fetch(`${downBase}/api/metrics`, { headers: AUTH });
  assert.equal(res.status, 200);
  const snapshot = await res.json();
  assert.equal(snapshot.dbOk, false);
  assert.equal(snapshot.outbox, null);
  assert.ok(snapshot.process.rssBytes > 0);
  const text = JSON.stringify(snapshot);
  assert.equal(text.includes('127.0.0.1'), false);
  assert.equal(text.includes('uyut_test'), false);
  assert.equal(text.includes(TOKEN), false);

  const prom = await fetch(`${downBase}/api/metrics?format=prometheus`, { headers: AUTH });
  assert.equal(prom.status, 200);
  assert.match(await prom.text(), /uyut_metrics_db_ok 0/);
});
