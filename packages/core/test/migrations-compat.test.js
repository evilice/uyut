// US-23/T-06: обратная совместимость миграций и откат.
// 1) Статический guard: миграции релиза только аддитивные — старый образ
//    обязан работать с новой схемой (порядок «миграция → приложение»).
// 2) Функциональный тест: данные, созданные «до релиза», переживают
//    аддитивную миграцию, а код, не знающий о новых колонках, продолжает
//    создавать заявки, двигать статусы и доставлять outbox.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  CURRENT_CONSENT_VERSION,
  normalizeRequest,
} from '../src/domain/request-contract.js';
import { createRequest, transitionRequest } from '../src/services/requests.js';
import { processOutboxBatch } from '../src/services/outbox-worker.js';
import { getReadiness } from '../src/services/readiness.js';
import { migrationsDir, readMigrations, runMigrations } from '../src/db/migrate.js';
import { createTestPool, resetAndMigrate } from './helpers/db.js';

const pool = createTestPool();
const dirs = [];
const NOW = new Date('2026-12-02T09:00:00Z');

const RAW = {
  formType: 'booking',
  _honey: '',
  name: 'Анна',
  contact: 'Телефон',
  phone: '+7 (908) 540-38-88',
  workshop: 'Гончарный круг',
  people: '2',
  date: '2026-12-05T12:00',
  comment: 'Хотим впервые',
  personalDataConsent: 'Да',
};

after(async () => {
  await pool.end();
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

function requestValue(overrides = {}) {
  const normalized = normalizeRequest(
    { ...RAW, ...overrides },
    { now: NOW, consentVersion: CURRENT_CONSENT_VERSION, source: 'site' },
  );
  assert.equal(normalized.ok, true, `нормализация не прошла: ${normalized.code}`);
  return normalized.value;
}

// Убираем строковые литералы, dollar-quoted тела функций и комментарии:
// keywords внутри триггеров и RAISE — не DDL самой миграции. Литералы
// вырезаются до dollar-тел, иначе '$$' внутри строки «съедает» настоящий
// DDL между двумя такими литералами. Ограничения разбора — TD-038.
function stripSqlNoise(sql) {
  return sql
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, "''")
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
}

const DESTRUCTIVE_PATTERNS = [
  {
    re: /\bDROP\s+(TABLE|SCHEMA|DATABASE|COLUMN|INDEX|CONSTRAINT|TRIGGER|FUNCTION)\b/i,
    what: 'DROP TABLE/SCHEMA/DATABASE/COLUMN/INDEX/CONSTRAINT/TRIGGER/FUNCTION',
  },
  { re: /\bRENAME\b/i, what: 'RENAME' },
  { re: /\bSET\s+DATA\s+TYPE\b/i, what: 'SET DATA TYPE' },
  { re: /\bALTER\s+COLUMN\s+["\w]+\s+(SET\s+DATA\s+)?TYPE\b/i, what: 'ALTER COLUMN ... TYPE' },
  { re: /\bSET\s+NOT\s+NULL\b/i, what: 'SET NOT NULL на существующей колонке' },
  { re: /\bDROP\s+DEFAULT\b/i, what: 'DROP DEFAULT' },
  { re: /(^|;)\s*TRUNCATE\b/i, what: 'TRUNCATE' },
  // DELETE FROM ловится и внутри data-modifying CTE (WITH ... DELETE FROM).
  { re: /\bDELETE\s+FROM\b/i, what: 'DELETE FROM' },
  { re: /(^|;)\s*UPDATE\s+["\w]/i, what: 'UPDATE данных' },
  { re: /(^|;)\s*WITH\b[^;]*\bUPDATE\s+["\w]/i, what: 'UPDATE данных в CTE' },
];

test('миграции релиза только аддитивные: нет DROP/RENAME/смены типов/удаления данных', async () => {
  const migrations = await readMigrations();
  assert.ok(migrations.length >= 1);
  for (const migration of migrations) {
    const sql = stripSqlNoise(migration.sql);
    for (const { re, what } of DESTRUCTIVE_PATTERNS) {
      assert.equal(
        re.test(sql),
        false,
        `${migration.file}: запрещённая неаддитивная операция (${what}); ` +
          'откат схемы вниз не поддерживается, удаление — только в следующем релизе',
      );
    }
  }
});

// Каталог миграций «нового релиза»: реальные файлы + аддитивная миграция,
// о которой текущий («старый») код ничего не знает.
async function fixtureWithAdditiveMigration(extraSql) {
  const dir = await mkdtemp(path.join(tmpdir(), 'uyut-compat-'));
  dirs.push(dir);
  const entries = await readdir(migrationsDir);
  for (const entry of entries) {
    if (entry.endsWith('.sql')) await copyFile(path.join(migrationsDir, entry), path.join(dir, entry));
  }
  const migrations = await readMigrations(dir);
  const nextVersion = Math.max(...migrations.map((m) => Number(m.version))) + 1;
  const file = `${String(nextVersion).padStart(4, '0')}_compat_probe.sql`;
  await writeFile(path.join(dir, file), extraSql);
  return { dir, nextVersion };
}

test('аддитивная миграция поверх данных: старый код создаёт заявки, двигает статусы и доставляет outbox', async () => {
  await resetAndMigrate(pool);
  const imageVersion = (await readMigrations()).length;

  // Данные «до релиза»: заявка, переход статуса, событие outbox.
  const seeded = await createRequest(requestValue(), {
    pool,
    idempotencyKey: 'compat-before',
    now: NOW,
  });
  await transitionRequest(seeded.request.id, 'pending', {
    pool,
    actor: 'admin-1',
    source: 'admin_ui',
    reason: 'Согласовали время',
    expectedVersion: seeded.request.version,
    now: NOW,
  });

  const { dir, nextVersion } = await fixtureWithAdditiveMigration(
    'ALTER TABLE requests ADD COLUMN compat_note text;\n' +
      'CREATE TABLE compat_probe (id integer PRIMARY KEY, note text);\n',
  );
  const applied = await runMigrations(pool, { dir });
  assert.deepEqual(applied.applied, [String(nextVersion)], 'применилась только новая миграция');

  // Старые данные не повреждены: заявка и история на месте, новая колонка пуста.
  const old = await pool.query(
    'SELECT client_name, status, version, compat_note FROM requests WHERE id = $1',
    [seeded.request.id],
  );
  assert.equal(old.rows.length, 1);
  assert.equal(old.rows[0].client_name, 'Анна');
  assert.equal(old.rows[0].status, 'pending');
  assert.equal(old.rows[0].compat_note, null);
  const history = await pool.query(
    'SELECT count(*)::int AS n FROM request_status_history WHERE request_id = $1',
    [seeded.request.id],
  );
  assert.equal(history.rows[0].n, 2, 'история статусов пережила миграцию');

  // «Старый» код (текущие сервисы, не знающие о compat_note) работает.
  const created = await createRequest(requestValue({ name: 'Мария' }), {
    pool,
    idempotencyKey: 'compat-after',
    now: NOW,
  });
  assert.equal(created.created, true);
  await transitionRequest(created.request.id, 'pending', {
    pool,
    actor: 'admin-1',
    source: 'admin_ui',
    expectedVersion: created.request.version,
    now: NOW,
  });

  // next_attempt_at у событий — часы БД (DEFAULT now()), поэтому worker
  // идёт с реальным временем: 2 создания + 2 перехода статуса = 4 события.
  const delivered = [];
  const summary = await processOutboxBatch({
    pool,
    deliver: async (event) => {
      delivered.push(event.dedupeKey);
    },
    now: () => new Date(),
  });
  assert.equal(summary.sent, 4, 'события до и после миграции доставлены');
  assert.equal(summary.dead, 0);
  assert.equal(new Set(delivered).size, 4);

  // Readiness «старого образа»: схема новее ожидаемой — это ok, не degraded.
  const readiness = await getReadiness(pool, {
    now: NOW,
    heartbeatMaxAgeMs: 0,
    expectedMigrationVersion: imageVersion,
  });
  assert.equal(readiness.status, 'ok');
  assert.equal(readiness.checks.migrations.status, 'ok');
  assert.equal(readiness.checks.migrations.applied, nextVersion);

  // Аудит append-only переживает миграцию.
  const audit = await pool.query('SELECT count(*)::int AS n FROM audit_events');
  assert.ok(audit.rows[0].n >= 2);
});

test('readiness старого образа: схема старше ожидаемой не блокирует приём заявок', async () => {
  await resetAndMigrate(pool);
  const imageVersion = (await readMigrations()).length;
  const { dir, nextVersion } = await fixtureWithAdditiveMigration(
    'CREATE TABLE compat_probe_extra (id integer PRIMARY KEY);\n',
  );
  await runMigrations(pool, { dir });

  // Схема новее образа — ok.
  const newer = await getReadiness(pool, {
    now: NOW,
    heartbeatMaxAgeMs: 0,
    expectedMigrationVersion: imageVersion,
  });
  assert.equal(newer.checks.migrations.status, 'ok');
  assert.equal(newer.checks.migrations.applied, nextVersion);

  // Схема старше образа (миграции не применены) — degraded migrations_pending.
  const pending = await getReadiness(pool, {
    now: NOW,
    heartbeatMaxAgeMs: 0,
    expectedMigrationVersion: nextVersion + 1,
  });
  assert.equal(pending.checks.migrations.status, 'degraded');
  assert.equal(pending.checks.migrations.code, 'migrations_pending');
});

test('guard ловит неаддитивную миграцию', async () => {
  const samples = [
    'ALTER TABLE requests DROP COLUMN comment;',
    'DROP TABLE outbox_events;',
    'DROP INDEX outbox_events_due_idx;',
    'ALTER TABLE requests RENAME COLUMN comment TO note;',
    'ALTER TABLE requests ALTER COLUMN people TYPE bigint;',
    'ALTER TABLE requests ALTER COLUMN comment SET NOT NULL;',
    'ALTER TABLE requests ALTER COLUMN people DROP DEFAULT;',
    'TRUNCATE requests;',
    'DELETE FROM requests;',
    "UPDATE requests SET status = 'new';",
    "WITH t AS (DELETE FROM requests RETURNING id) INSERT INTO probe SELECT id FROM t;",
    "WITH t AS (UPDATE requests SET status = 'new' RETURNING id) INSERT INTO probe SELECT id FROM t;",
    // '$$' в строковых литералах не должен прятать DDL между ними.
    "SELECT '$$'; DROP TABLE requests; SELECT '$$';",
  ];
  for (const sql of samples) {
    const stripped = stripSqlNoise(sql);
    assert.ok(
      DESTRUCTIVE_PATTERNS.some(({ re }) => re.test(stripped)),
      `guard должен ловить: ${sql}`,
    );
  }
  // Легитимные конструкции не ловятся: триггеры, комментарии, ADD COLUMN.
  const legit = [
    'ALTER TABLE outbox_events ADD COLUMN claim_seq bigint NOT NULL DEFAULT 0;',
    'ALTER TABLE outbox_events ADD CONSTRAINT outbox_events_claim_seq_nonnegative CHECK (claim_seq >= 0);',
    "CREATE TRIGGER audit_events_no_update BEFORE UPDATE OR DELETE ON audit_events FOR EACH ROW EXECUTE FUNCTION reject_audit_change();",
    "-- DROP TABLE это комментарий\nCREATE TABLE probe (id int);",
    "CREATE FUNCTION f() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'TRUNCATE запрещён'; END; $$ LANGUAGE plpgsql;",
  ];
  for (const sql of legit) {
    const stripped = stripSqlNoise(sql);
    assert.equal(
      DESTRUCTIVE_PATTERNS.some(({ re }) => re.test(stripped)),
      false,
      `guard не должен ловить: ${sql}`,
    );
  }
});