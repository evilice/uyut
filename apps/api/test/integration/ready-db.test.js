// Integration-проверки /api/ready (US-23/T-03): живой HTTP + PostgreSQL.
// БД недоступна и worker остановлен (протухший heartbeat) видны в readiness;
// /api/health остаётся liveness. Запускаются в npm run test:db.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { createHandler } from '../../app.js';
import { loadConfig } from '../../config.js';
import { createPool } from '../../../../packages/core/src/db/pool.js';
import { readMigrations } from '../../../../packages/core/src/db/migrate.js';
import { getReadiness } from '../../../../packages/core/src/services/readiness.js';
import { recordWorkerHeartbeat } from '../../../../packages/core/src/services/heartbeat.js';
import { createTestPool, resetAndMigrate } from '../../../../packages/core/test/helpers/db.js';

const config = loadConfig({ PUBLIC_DIR: process.cwd() });
const logger = { warn: () => {}, error: () => {}, log: () => {} };
const EXPECTED_MIGRATION_VERSION = Math.max(
  ...(await readMigrations()).map((migration) => Number(migration.version)),
);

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

before(async () => {
  pool = createTestPool();
  await resetAndMigrate(pool);
  ({ server, base } = await startServer(
    createHandler({
      config,
      logger,
      readiness: () => getReadiness(pool, { expectedMigrationVersion: EXPECTED_MIGRATION_VERSION }),
    }),
  ));

  // БД недоступна: заведомо закрытый порт, быстрый отказ соединения.
  const downPool = createPool({
    connectionString: 'postgres://uyut:uyut@127.0.0.1:1/uyut_test',
    connectionTimeoutMillis: 2000,
    onError: () => {},
  });
  ({ server: downServer, base: downBase } = await startServer(
    createHandler({
      config,
      logger,
      readiness: () => getReadiness(downPool),
    }),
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

test('ready: свежий heartbeat и применённые миграции → 200 ok', async () => {
  await recordWorkerHeartbeat(pool);
  const res = await fetch(`${base}/api/ready`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.checks.db.status, 'ok');
  assert.equal(body.checks.migrations.status, 'ok');
  assert.equal(body.checks.worker.status, 'ok');
  assert.equal(body.checks.outbox.status, 'ok');
  assert.ok(Number.isInteger(body.durationMs));
});

test('ready: worker остановлен (heartbeat протух) → 503 worker_heartbeat_stale', async () => {
  await recordWorkerHeartbeat(pool, { now: new Date(Date.now() - 10 * 60_000) });
  const res = await fetch(`${base}/api/ready`);
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.status, 'failing');
  assert.equal(body.checks.worker.code, 'worker_heartbeat_stale');
  // Liveness не зависит от worker: health продолжает отвечать 200.
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
});

test('ready: БД недоступна → 503 db_unavailable без строки подключения; health жив', async () => {
  const res = await fetch(`${downBase}/api/ready`);
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.status, 'failing');
  assert.equal(body.checks.db.code, 'db_unavailable');
  const text = JSON.stringify(body);
  assert.equal(text.includes('127.0.0.1'), false);
  assert.equal(text.includes('uyut_test'), false);
  const health = await fetch(`${downBase}/api/health`);
  assert.equal(health.status, 200);
});