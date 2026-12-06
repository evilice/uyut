// US-24/T-01: реестр версий согласия — сид, выбор активной версии,
// append-only и ссылочная целостность заявок.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadActiveConsentVersion } from '../src/db/consent.js';
import { migrationsDir, runMigrations } from '../src/db/migrate.js';
import { resetDatabase } from '../src/db/reset.js';
import { ACTIVE_CONSENT_VERSION, SEEDED_CONSENT_VERSION } from './helpers/consent.js';
import { createTestPool, resetAndMigrate, withRollback } from './helpers/db.js';

const pool = createTestPool();
const dirs = [];

after(async () => {
  await pool.end();
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function expectFailure(client, action, pattern) {
  await client.query('SAVEPOINT consent_failure');
  await assert.rejects(action, pattern);
  await client.query('ROLLBACK TO SAVEPOINT consent_failure');
}

test('реестр содержит известные редакции, активна последняя утверждённая', async () => {
  await resetAndMigrate(pool);

  const { rows } = await pool.query(
    'SELECT version, document_url, approved_by FROM consent_versions ORDER BY version',
  );
  assert.deepEqual(rows, [
    {
      version: SEEDED_CONSENT_VERSION,
      document_url: '/consent-2026-11-29.html',
      approved_by: 'owner',
    },
    {
      version: ACTIVE_CONSENT_VERSION,
      document_url: '/consent-2026-12-06.html',
      approved_by: 'owner',
    },
  ]);
  assert.equal(await loadActiveConsentVersion(pool), ACTIVE_CONSENT_VERSION);
});

test('0009 применяется поверх 0001–0008 с существующими заявками', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'uyut-consent-migrate-'));
  dirs.push(dir);
  for (const entry of await readdir(migrationsDir)) {
    if (entry.endsWith('.sql') && Number(entry.slice(0, 4)) <= 8) {
      await copyFile(path.join(migrationsDir, entry), path.join(dir, entry));
    }
  }

  await resetDatabase(pool);
  const before = await runMigrations(pool, { dir });
  assert.ok(before.applied.includes('8'), 'схема дошла до 0008');

  const inserted = await pool.query(
    `INSERT INTO requests (
       source, form_type, client_name, contact_type, contact_value, consent_version
     ) VALUES ('site', 'booking', 'Анна', 'phone', '+79085403888', $1)
     RETURNING id`,
    [SEEDED_CONSENT_VERSION],
  );

  // Добавляем 0009 в тот же временный каталог: будущие миграции не должны
  // влиять на ожидание «применилась только 0009».
  await copyFile(
    path.join(migrationsDir, '0009_consent_versions.sql'),
    path.join(dir, '0009_consent_versions.sql'),
  );
  const applied = await runMigrations(pool, { dir });
  assert.deepEqual(applied.applied, ['9'], 'поверх данных применилась только 0009');

  const old = await pool.query(
    'SELECT client_name, consent_version FROM requests WHERE id = $1',
    [inserted.rows[0].id],
  );
  assert.deepEqual(old.rows[0], {
    client_name: 'Анна',
    consent_version: SEEDED_CONSENT_VERSION,
  });
  assert.equal(await loadActiveConsentVersion(pool), ACTIVE_CONSENT_VERSION);

  const fresh = await pool.query(
    `INSERT INTO requests (
       source, form_type, client_name, contact_type, contact_value, consent_version
     ) VALUES ('site', 'booking', 'Мария', 'phone', '+79085403889', $1)
     RETURNING consent_version`,
    [ACTIVE_CONSENT_VERSION],
  );
  assert.equal(fresh.rows[0].consent_version, ACTIVE_CONSENT_VERSION);

  await resetAndMigrate(pool);
});

test('новая редакция становится активной, старые строки не переписываются', async () => {
  await withRollback(pool, async (client) => {
    const before = await client.query(
      'SELECT version, document_url, approved_by, approved_at, created_at FROM consent_versions ORDER BY version',
    );

    await client.query(
      `INSERT INTO consent_versions (version, document_url, approved_by, approved_at)
       VALUES ('2027-01-15', '/consent-2027-01-15.html', 'owner', '2027-01-15T12:00:00+04:00')`,
    );

    assert.equal(await loadActiveConsentVersion(client), '2027-01-15');

    const after = await client.query(
      `SELECT version, document_url, approved_by, approved_at, created_at
         FROM consent_versions
        WHERE version <> '2027-01-15'
        ORDER BY version`,
    );
    assert.deepEqual(after.rows, before.rows, 'старые редакции не изменились');
  });
});

test('реестр append-only: UPDATE, DELETE и TRUNCATE запрещены', async () => {
  await withRollback(pool, async (client) => {
    await expectFailure(
      client,
      () => client.query("UPDATE consent_versions SET approved_by = 'x' WHERE version = $1", [
        ACTIVE_CONSENT_VERSION,
      ]),
      /consent_versions append-only/,
    );
    await expectFailure(
      client,
      () => client.query('DELETE FROM consent_versions WHERE version = $1', [SEEDED_CONSENT_VERSION]),
      /consent_versions append-only/,
    );
    // FK заявок сам блокирует TRUNCATE раньше триггера; снимаем его внутри
    // транзакции, чтобы проверить именно append-only триггер. Откат вернёт всё.
    await client.query('ALTER TABLE requests DROP CONSTRAINT requests_consent_version_ref');
    await expectFailure(client, () => client.query('TRUNCATE consent_versions'), /consent_versions append-only/);
  });
});

test('версия и ссылка на текст проверяются ограничениями', async () => {
  await withRollback(pool, async (client) => {
    await expectFailure(
      client,
      () =>
        client.query(
          `INSERT INTO consent_versions (version, document_url, approved_by, approved_at)
           VALUES ('v2', '/consent.html', 'owner', '2027-01-16T12:00:00+04:00')`,
        ),
      /consent_versions_version_format/,
    );
    for (const url of ['https://example.org/consent.html', '//example.org/consent.html']) {
      await expectFailure(
        client,
        () =>
          client.query(
            `INSERT INTO consent_versions (version, document_url, approved_by, approved_at)
             VALUES ('2027-01-16', $1, 'owner', '2027-01-16T12:00:00+04:00')`,
            [url],
          ),
        /consent_versions_document_url_local/,
      );
    }
  });
});

test('заявка может ссылаться только на версию из реестра', async () => {
  await withRollback(pool, async (client) => {
    await expectFailure(
      client,
      () =>
        client.query(
          `INSERT INTO requests (
             source, form_type, client_name, contact_type, contact_value, consent_version
           ) VALUES ('site', 'booking', 'Анна', 'phone', '+79085403888', '2027-01-01')`,
        ),
      /requests_consent_version_ref/,
    );
  });
});

test('версию согласия заявки нельзя переписать', async () => {
  await withRollback(pool, async (client) => {
    const inserted = await client.query(
      `INSERT INTO requests (
         source, form_type, client_name, contact_type, contact_value, consent_version
       ) VALUES ('site', 'booking', 'Анна', 'phone', '+79085403888', $1)
       RETURNING id`,
      [SEEDED_CONSENT_VERSION],
    );

    await expectFailure(
      client,
      () =>
        client.query(
          'UPDATE requests SET consent_version = $1, version = version + 1 WHERE id = $2',
          [ACTIVE_CONSENT_VERSION, inserted.rows[0].id],
        ),
      /consent_version неизменяема/,
    );
  });
});
