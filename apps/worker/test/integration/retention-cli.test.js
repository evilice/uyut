// US-24/T-02: ручной запуск retention через CLI worker'а.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import { RETENTION_LOCK_KEY } from '../../../../packages/core/src/services/retention.js';
import {
  createTestPool,
  resetAndMigrate,
  testDatabaseUrl,
} from '../../../../packages/core/test/helpers/db.js';

const pool = createTestPool();
const ROOT = process.cwd();

after(async () => {
  await pool.end();
});

function runCli(args) {
  return spawnSync(process.execPath, ['apps/worker/cli.js', 'retention', ...args], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: testDatabaseUrl() },
    encoding: 'utf8',
    timeout: 30_000,
  });
}

async function seedOldRequest() {
  const { rows } = await pool.query(
    `INSERT INTO requests (
       source, form_type, status, client_name, contact_type, contact_value,
       comment, payload, consent_version, updated_at
     ) VALUES ('site', 'booking', 'completed', 'Анна', 'phone', '+79085403888',
       'Хотим впервые', '{}'::jsonb, '2026-11-29', '2024-01-01T00:00:00Z')
     RETURNING id`,
  );
  await pool.query(
    `INSERT INTO idempotency_keys (
       scope, key, request_id, request_hash, expires_at, created_at
     ) VALUES ('requests.create', 'old-key', $1, 'hash', '2024-01-02T00:00:00Z',
       '2024-01-01T00:00:00Z')`,
    [rows[0].id],
  );
  return rows[0].id;
}

test('CLI retention: dry-run по умолчанию, --apply меняет данные, lock → 75', async () => {
  await resetAndMigrate(pool);
  const requestId = await seedOldRequest();

  const dry = runCli(['--types', 'requests,idempotency_keys']);
  assert.equal(dry.status, 0, dry.stderr);
  const dryReport = JSON.parse(dry.stdout);
  assert.equal(dryReport.status, 'ok');
  assert.equal(dryReport.dryRun, true);
  assert.equal(dryReport.totals.affected, 0);

  const apply = runCli(['--apply', '--types', 'requests,idempotency_keys', '--batch-size', '1']);
  assert.equal(apply.status, 0, apply.stderr);
  const applyReport = JSON.parse(apply.stdout);
  assert.equal(applyReport.dryRun, false);
  assert.equal(applyReport.totals.affected, 2);
  for (const pii of ['Анна', '+79085403888', '9085403888', 'Хотим впервые']) {
    assert.equal(apply.stdout.includes(pii), false, `ПДн в stdout CLI: ${pii}`);
  }

  const request = await pool.query('SELECT client_name, contact_value FROM requests WHERE id = $1', [
    requestId,
  ]);
  assert.equal(request.rows[0].client_name, 'Анонимизировано');
  assert.equal(request.rows[0].contact_value, '—');
  const keys = await pool.query('SELECT count(*)::int AS n FROM idempotency_keys');
  assert.equal(keys.rows[0].n, 0);

  const emptyTypes = runCli(['--types', ',']);
  assert.equal(emptyTypes.status, 1);
  assert.match(emptyTypes.stderr, /--types/);

  const holder = await pool.connect();
  try {
    await holder.query('SELECT pg_advisory_lock($1)', [RETENTION_LOCK_KEY]);
    const locked = runCli(['--types', 'requests']);
    assert.equal(locked.status, 75);
    assert.equal(JSON.parse(locked.stdout).status, 'locked');
  } finally {
    await holder.query('SELECT pg_advisory_unlock($1)', [RETENTION_LOCK_KEY]);
    holder.release();
  }
});
