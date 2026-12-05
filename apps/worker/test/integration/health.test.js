// Integration-проверки worker health (US-23/T-03): CLI `health` на живой
// тестовой БД. Свежий heartbeat → код 0, протухший/отсутствующий → код 1.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { recordWorkerHeartbeat } from '../../../../packages/core/src/services/heartbeat.js';
import { createTestPool, resetAndMigrate, testDatabaseUrl } from '../../../../packages/core/test/helpers/db.js';

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const CLI = path.join(ROOT, 'apps/worker/cli.js');

let pool;

function runHealth(extraEnv = {}) {
  return spawnSync('node', [CLI, 'health'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: testDatabaseUrl(), ...extraEnv },
    timeout: 60_000,
  });
}

before(async () => {
  pool = createTestPool();
  await resetAndMigrate(pool);
});

beforeEach(async () => {
  await resetAndMigrate(pool);
});

after(async () => {
  await pool.end();
});

test('health: свежий heartbeat → код 0 и status ok', async () => {
  await recordWorkerHeartbeat(pool);
  const result = runHealth();
  assert.equal(result.status, 0, `cli health: ${result.stderr}`);
  const body = JSON.parse(result.stdout);
  assert.equal(body.status, 'ok');
  assert.equal(body.checks.worker.status, 'ok');
  // Строка подключения (пароль, хост, имя БД) не печатается.
  assert.equal(result.stdout.includes('test-password'), false);
  assert.equal(result.stdout.includes('127.0.0.1'), false);
  assert.equal(result.stdout.includes('uyut_test'), false);
});

test('health: переполнение очереди — не отказ worker, код 0', async () => {
  await recordWorkerHeartbeat(pool);
  await pool.query(
    `INSERT INTO outbox_events (type, version, payload, status, dedupe_key, occurred_at)
     SELECT 'request.created', 1, '{}'::jsonb, 'pending', 'health:' || g, now()
     FROM generate_series(1, 1001) AS g`,
  );
  const result = runHealth();
  assert.equal(result.status, 0, `cli health: ${result.stderr}`);
  const body = JSON.parse(result.stdout);
  assert.equal(body.status, 'ok');
  assert.deepEqual(Object.keys(body.checks), ['db', 'worker']);
});

test('health: OUTBOX_HEARTBEAT_MS=0 отключает проверку свежести', async () => {
  // Heartbeat нет вовсе, но мониторинг отключён оператором.
  const result = runHealth({ OUTBOX_HEARTBEAT_MS: '0' });
  assert.equal(result.status, 0, `cli health: ${result.stderr}`);
  const body = JSON.parse(result.stdout);
  assert.equal(body.checks.worker.code, 'worker_monitoring_disabled');
});

test('health: worker остановлен (heartbeat протух) → код 1 и failing', async () => {
  await recordWorkerHeartbeat(pool, { now: new Date(Date.now() - 10 * 60_000) });
  const result = runHealth();
  assert.equal(result.status, 1);
  const body = JSON.parse(result.stdout);
  assert.equal(body.status, 'failing');
  assert.equal(body.checks.worker.code, 'worker_heartbeat_stale');
});

test('health: heartbeat нет вовсе → код 1 worker_no_heartbeat', async () => {
  const result = runHealth();
  assert.equal(result.status, 1);
  const body = JSON.parse(result.stdout);
  assert.equal(body.checks.worker.code, 'worker_no_heartbeat');
});