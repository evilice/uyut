// Integration-проверки восстановления бэкапа (US-23/T-02):
// реальный PostgreSQL в Docker → настоящие миграции → сид → backup.sh →
// restore.sh во временную БД → smoke, отчёт, история, метрика; повреждённый
// архив, неверный ключ, старый бэкап, lock и остановленная БД дают ошибку.
// Нужны docker compose, openssl, flock и стандартные coreutils.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const BACKUP_SCRIPT = path.join(ROOT, 'deploy/backup.sh');
const RESTORE_SCRIPT = path.join(ROOT, 'deploy/restore.sh');
const HOST_TOOLS = ['bash', 'openssl', 'flock', 'sha256sum', 'stat', 'find', 'awk', 'sed', 'head', 'tail', 'mktemp', 'tr', 'sort'];

function commandWorks(command, args = ['--version']) {
  const result = spawnSync(command, args, { stdio: 'ignore' });
  return result.status === 0;
}

function commandExists(command) {
  return spawnSync('sh', ['-c', `command -v "${command}"`], { stdio: 'ignore' }).status === 0;
}

function skipReason() {
  if (!commandWorks('docker', ['compose', 'version'])) {
    return 'docker compose недоступен';
  }
  for (const tool of HOST_TOOLS) {
    if (!commandExists(tool)) {
      return `нет ${tool}`;
    }
  }
  return false;
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
}

function compose(project, composeFile, args, options = {}) {
  return run('docker', ['compose', '-f', composeFile, '-p', project, ...args], options);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function psql(project, composeFile, db, sql) {
  return compose(
    project,
    composeFile,
    ['exec', '-T', 'db', 'psql', '-v', 'ON_ERROR_STOP=1', '-tA', '-U', 'uyut', '-d', db, '-c', sql],
    { timeout: 60_000 },
  );
}

test('restore: безопасный stderr не пропускает DETAIL и значения строк', () => {
  const fixture = path.join(os.tmpdir(), `uyut-restore-stderr-${process.pid}-${randomBytes(3).toString('hex')}.log`);
  fs.writeFileSync(fixture, [
    'pg_restore: error: could not execute query: ERROR: duplicate key value violates unique constraint "requests_contact_key"',
    'pg_restore: error: COPY failed for table "requests": ERROR: invalid input syntax: "+79990000000"',
    'DETAIL:  Key (contact_value)=(+79990000000) already exists.',
    'COMMAND:  INSERT INTO requests (contact_value) VALUES (\'+79990000000\');',
    'psql: error: connection to server at "db" failed: Connection refused',
    'service "db" is not running',
  ].join('\n') + '\n');
  const result = run('bash', [
    '-c', 'source "$1"; restore_safe_stderr "$2"',
    'bash',
    path.join(ROOT, 'deploy/lib/restore-stderr.sh'),
    fixture,
  ]);
  fs.rmSync(fixture, { force: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /pg_restore: error: could not execute query/);
  assert.match(result.stdout, /pg_restore: error: COPY failed for table "requests"/);
  assert.match(result.stdout, /psql: error: connection/);
  assert.match(result.stdout, /service "db" is not running/);
  assert.equal(result.stdout.includes('+79990000000'), false, 'телефон не попал в фильтр');
  assert.equal(result.stdout.includes('DETAIL'), false, 'DETAIL отброшен');
  assert.equal(result.stdout.includes('COMMAND'), false, 'COMMAND отброшен');
  assert.equal(result.stdout.includes('INSERT'), false, 'SQL не попал в фильтр');
});

test(
  'восстановление: backup → restore во временную БД, smoke, отчёт и ошибки',
  // В CI не пропускаем молча: если Docker/coreutils нет — шаг должен упасть.
  { skip: process.env.CI ? false : skipReason() },
  async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uyut-restore-test-'));
    const project = `uyut-restore-test-${process.pid}-${randomBytes(3).toString('hex')}`;
    const composeFile = path.join(tmp, 'compose.yml');
    const backupDir = path.join(tmp, 'backups');
    const keyFile = path.join(tmp, 'backup.key');
    const missingEnv = path.join(tmp, 'missing.env');

    fs.mkdirSync(backupDir, { mode: 0o755 });
    fs.writeFileSync(keyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
    fs.chmodSync(keyFile, 0o600);
    fs.writeFileSync(
      composeFile,
      `services:
  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_DB: uyut
      POSTGRES_USER: uyut
      POSTGRES_PASSWORD: test-password
    ports:
      - "127.0.0.1::5432"
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U uyut -d uyut"]
      interval: 1s
      timeout: 2s
      retries: 60
`,
    );

    const scriptEnv = {
      ...process.env,
      BACKUP_DIR: backupDir,
      BACKUP_ALLOW_SAME_DEVICE: '1',
      BACKUP_ALLOW_UNKNOWN_DB_DEVICE: '1',
      BACKUP_ENCRYPTION_KEY_FILE: keyFile,
      BACKUP_COMPOSE_FILE: composeFile,
      BACKUP_COMPOSE_PROJECT: project,
      BACKUP_PG_SERVICE: 'db',
      BACKUP_ENV_FILE: missingEnv,
    };
    const keyValue = fs.readFileSync(keyFile, 'utf8').trim();
    const reportFile = path.join(backupDir, 'last-restore.json');
    const historyFile = path.join(backupDir, 'restore-history.jsonl');
    const metricsFile = path.join(backupDir, 'restore.prom');

    t.after(() => {
      compose(project, composeFile, ['down', '-v', '--remove-orphans'], {
        stdio: 'ignore',
        timeout: 120_000,
      });
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    // cron запускает ./deploy/restore.sh, значит executable bit обязателен.
    assert.ok(fs.statSync(RESTORE_SCRIPT).mode & 0o111, 'deploy/restore.sh исполняемый');

    const up = compose(project, composeFile, ['up', '-d', '--wait', 'db'], {
      timeout: 180_000,
    });
    assert.equal(up.status, 0, `docker compose up: ${up.stderr}`);

    // Настоящие миграции проекта через штатный runner: smoke проверяет
    // реальную схему, а не её макет.
    const port = compose(project, composeFile, ['port', 'db', '5432'], { timeout: 30_000 });
    assert.equal(port.status, 0, `compose port: ${port.stderr}`);
    const hostPort = port.stdout.trim().split(':').pop();
    const migrate = run('node', ['packages/core/src/db/cli.js', 'migrate'], {
      cwd: ROOT,
      env: {
        ...process.env,
        DATABASE_URL: `postgres://uyut:test-password@127.0.0.1:${hostPort}/uyut`,
        POSTGRES_APP_PASSWORD: 'test-app-password-123',
      },
      timeout: 120_000,
    });
    assert.equal(migrate.status, 0, `migrate: ${migrate.stderr}`);

    const seed = psql(
      project,
      composeFile,
      'uyut',
      `INSERT INTO requests (source, form_type, client_name, contact_type, contact_value, consent_version)
         VALUES ('site', 'booking', 'Тестовый клиент', 'phone', '+79990000000', '2026-11-29');
       INSERT INTO request_status_history (request_id, to_status, actor, source)
         SELECT id, 'new', 'site', 'site' FROM requests;
       INSERT INTO audit_events (actor, source, action, entity_type)
         VALUES ('test', 'system', 'request.created', 'request');
       INSERT INTO outbox_events (type, version, payload, dedupe_key, occurred_at)
         VALUES ('request.created', 1, '{}'::jsonb, 'request.created:test-seed', now());`,
    );
    assert.equal(seed.status, 0, `psql seed: ${seed.stderr}`);

    const firstBackup = run('bash', [BACKUP_SCRIPT], { env: scriptEnv, timeout: 120_000 });
    assert.equal(firstBackup.status, 0, `backup.sh: ${firstBackup.stderr}`);
    const dumps = fs.readdirSync(backupDir).filter((name) => name.endsWith('.dump.enc')).sort();
    assert.equal(dumps.length, 1);
    const dumpFile = path.join(backupDir, dumps[0]);

    // 1. Успешное восстановление: smoke, отчёт, временная БД удалена.
    const first = run('bash', [RESTORE_SCRIPT], { env: scriptEnv, timeout: 180_000 });
    assert.equal(first.status, 0, `restore.sh: ${first.stderr}`);
    const report = readJson(reportFile);
    assert.equal(report.status, 'ok');
    assert.equal(report.exit_code, 0);
    assert.equal(report.error, null);
    assert.equal(report.backup_file, dumps[0]);
    assert.equal(report.backup_sha256, readJson(`${dumpFile}.json`).sha256);
    assert.ok(report.backup_age_seconds >= 0 && report.backup_age_seconds < 3600);
    assert.equal(report.rto_ok, 1);
    assert.equal(report.restore_db_dropped, 1);
    assert.match(report.restore_db, /^uyut_restore_\d{8}T\d{6}Z_\d+$/);
    const migrationCount = fs.readdirSync(path.join(ROOT, 'packages/core/migrations'))
      .filter((name) => name.endsWith('.sql')).length;
    assert.equal(report.smoke.schema_migrations, migrationCount);
    assert.equal(report.smoke.requests, 1);
    assert.equal(report.smoke.request_status_history, 1);
    assert.equal(report.smoke.consent_versions_present, 1);
    assert.equal(report.smoke.consent_versions, 2);
    assert.equal(report.smoke.retention_policy_present, 1);
    assert.equal(report.smoke.retention_policy, 7);
    assert.equal(report.smoke.retention_state_present, 1);
    assert.equal(report.smoke.audit_events, 1);
    assert.equal(report.smoke.outbox_events, 1);
    assert.equal(report.smoke.last_request_number, 1);
    assert.equal(report.smoke.bookings_present, 0);
    assert.equal(fs.statSync(reportFile).mode & 0o777, 0o600);

    // Временной БД не осталось, рабочая БД не тронута.
    const leftover = psql(project, composeFile, 'postgres',
      "SELECT count(*) FROM pg_database WHERE datname LIKE 'uyut_restore_%';");
    assert.equal(leftover.stdout.trim(), '0', 'временные БД удалены');
    const prodCount = psql(project, composeFile, 'uyut', 'SELECT count(*) FROM requests;');
    assert.equal(prodCount.stdout.trim(), '1', 'рабочая БД не изменена');
    assert.deepEqual(
      fs.readdirSync(backupDir).filter((name) => name.startsWith('.restore-')),
      [],
      'расшифрованный дамп удалён',
    );

    // История и метрика успеха.
    const historyLines = fs.readFileSync(historyFile, 'utf8').trim().split('\n');
    assert.equal(historyLines.length, 1);
    assert.equal(JSON.parse(historyLines[0]).status, 'ok');
    assert.equal(fs.statSync(historyFile).mode & 0o777, 0o600);
    assert.match(fs.readFileSync(metricsFile, 'utf8'), /uyut_restore_last_run_success 1/);
    assert.equal(fs.statSync(metricsFile).mode & 0o777, 0o600);

    // Секреты не попадают ни в stdout, ни в stderr.
    for (const output of [first.stdout, first.stderr]) {
      assert.equal(output.includes(keyValue), false, 'ключ не попал в вывод');
      assert.equal(output.includes('test-password'), false, 'пароль не попал в вывод');
      assert.equal(output.includes('DATABASE_URL'), false, 'DATABASE_URL не попал в вывод');
      assert.equal(output.includes('+79990000000'), false, 'контакт не попал в вывод');
      assert.equal(output.includes('Тестовый клиент'), false, 'имя не попало в вывод');
    }

    // 1b. Остатки прерванного запуска (SIGKILL): расшифрованный каталог и
    //     временная БД убираются следующим запуском под lock.
    const leftoverDir = path.join(backupDir, '.restore-LEFTOVER');
    fs.mkdirSync(leftoverDir);
    fs.writeFileSync(path.join(leftoverDir, 'restore.dump'), 'plain-data');
    const leftoverDb = psql(project, composeFile, 'postgres', 'CREATE DATABASE uyut_restore_leftover;');
    assert.equal(leftoverDb.status, 0, `create leftover db: ${leftoverDb.stderr}`);
    const cleanupRun = run('bash', [RESTORE_SCRIPT], { env: scriptEnv, timeout: 180_000 });
    assert.equal(cleanupRun.status, 0, `restore.sh (cleanup): ${cleanupRun.stderr}`);
    assert.equal(fs.existsSync(leftoverDir), false, 'каталог прерванного запуска удалён');
    const leftoverAfter = psql(project, composeFile, 'postgres',
      "SELECT count(*) FROM pg_database WHERE datname = 'uyut_restore_leftover';");
    assert.equal(leftoverAfter.stdout.trim(), '0', 'БД прерванного запуска удалена');

    // 2. Без аргумента выбирается самый свежий бэкап.
    const secondBackup = run('bash', [BACKUP_SCRIPT], { env: scriptEnv, timeout: 120_000 });
    assert.equal(secondBackup.status, 0, `второй backup.sh: ${secondBackup.stderr}`);
    const newer = fs.readdirSync(backupDir).filter((name) => name.endsWith('.dump.enc')).sort().pop();
    const latest = run('bash', [RESTORE_SCRIPT], { env: scriptEnv, timeout: 180_000 });
    assert.equal(latest.status, 0, `restore.sh (latest): ${latest.stderr}`);
    assert.equal(readJson(reportFile).backup_file, newer);

    // 2b. stderr восстановления не пропускает значения строк. View с
    //     функцией, падающей на значении, проверяет и фильтр, и debug-режим.
    const piiMarker = '+79990000000';
    const piiSetup = psql(
      project,
      composeFile,
      'uyut',
      `ALTER TABLE schema_migrations RENAME TO schema_migrations_real;
       CREATE FUNCTION pii_probe(v text) RETURNS boolean LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'probe +79990000000'; RETURN true; END $$;
       CREATE VIEW schema_migrations AS
         SELECT * FROM schema_migrations_real WHERE pii_probe(version);`,
    );
    assert.equal(piiSetup.status, 0, `pii setup: ${piiSetup.stderr}`);
    const dumpsBeforePii = new Set(
      fs.readdirSync(backupDir).filter((name) => name.endsWith('.dump.enc')),
    );
    const piiBackup = run('bash', [BACKUP_SCRIPT], { env: scriptEnv, timeout: 120_000 });
    assert.equal(piiBackup.status, 0, `backup.sh (pii): ${piiBackup.stderr}`);
    const newPiiDumps = fs.readdirSync(backupDir)
      .filter((name) => name.endsWith('.dump.enc') && !dumpsBeforePii.has(name));
    assert.equal(newPiiDumps.length, 1, 'PII-бэкап создан');
    const piiDump = path.join(backupDir, newPiiDumps[0]);
    const piiTeardown = psql(
      project,
      composeFile,
      'uyut',
      `DROP VIEW schema_migrations;
       DROP FUNCTION pii_probe(text);
       ALTER TABLE schema_migrations_real RENAME TO schema_migrations;`,
    );
    assert.equal(piiTeardown.status, 0, `pii teardown: ${piiTeardown.stderr}`);

    const piiRestore = run('bash', [RESTORE_SCRIPT, piiDump], { env: scriptEnv, timeout: 180_000 });
    assert.notEqual(piiRestore.status, 0);
    assert.ok(['restore', 'smoke'].includes(readJson(reportFile).error));
    assert.equal(piiRestore.stderr.includes(piiMarker), false, 'телефон не попал в фильтр');

    const piiDebug = run('bash', [RESTORE_SCRIPT, piiDump], {
      env: { ...scriptEnv, RESTORE_DEBUG: '1' },
      timeout: 180_000,
    });
    assert.notEqual(piiDebug.status, 0);
    assert.equal(piiDebug.stderr.includes(piiMarker), true, 'RESTORE_DEBUG показывает полный stderr');

    const debugEnv = path.join(tmp, 'debug.env');
    fs.writeFileSync(debugEnv, 'RESTORE_DEBUG=1\n');
    const piiEnvDebug = run('bash', [RESTORE_SCRIPT, piiDump], {
      env: { ...scriptEnv, BACKUP_ENV_FILE: debugEnv },
      timeout: 180_000,
    });
    assert.notEqual(piiEnvDebug.status, 0);
    assert.equal(piiEnvDebug.stderr.includes(piiMarker), false, 'RESTORE_DEBUG из .env игнорируется');
    fs.rmSync(piiDump);
    fs.rmSync(`${piiDump}.json`);

    // 3. Повреждённый файл: sha256 не совпадает с метаданными.
    const corrupt = path.join(backupDir, 'uyut-20000101T000000Z-0.dump.enc');
    fs.copyFileSync(dumpFile, corrupt);
    fs.copyFileSync(`${dumpFile}.json`, `${corrupt}.json`);
    fs.appendFileSync(corrupt, 'corruption');
    const badSha = run('bash', [RESTORE_SCRIPT, corrupt], { env: scriptEnv, timeout: 60_000 });
    assert.notEqual(badSha.status, 0);
    assert.equal(readJson(reportFile).error, 'sha_mismatch');
    fs.rmSync(corrupt);
    fs.rmSync(`${corrupt}.json`);

    // 4. Неверный ключ: расшифровка не проходит.
    const wrongKey = path.join(tmp, 'wrong.key');
    fs.writeFileSync(wrongKey, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
    const wrong = run('bash', [RESTORE_SCRIPT, dumpFile], {
      env: { ...scriptEnv, BACKUP_ENCRYPTION_KEY_FILE: wrongKey },
      timeout: 60_000,
    });
    assert.notEqual(wrong.status, 0);
    assert.ok(['decrypt', 'verify'].includes(readJson(reportFile).error));

    // 5. Старый бэкап: по умолчанию отказ, RESTORE_MAX_AGE_HOURS=0 разрешает.
    const metaFile = `${dumpFile}.json`;
    const metaOriginal = fs.readFileSync(metaFile, 'utf8');
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000)
      .toISOString().replace(/\.\d{3}Z$/, 'Z');
    // Прицельно по finished_at: started_at может совпадать с finished_at.
    fs.writeFileSync(metaFile, metaOriginal.replace(/"finished_at": "[^"]*"/, `"finished_at": "${threeDaysAgo}"`));
    const stale = run('bash', [RESTORE_SCRIPT, dumpFile], { env: scriptEnv, timeout: 60_000 });
    assert.notEqual(stale.status, 0);
    assert.equal(readJson(reportFile).error, 'stale_backup');
    // Ослабление возраста не должно читаться из .env — только env/cron.
    const weakenEnv = path.join(tmp, 'weaken.env');
    fs.writeFileSync(weakenEnv, 'RESTORE_MAX_AGE_HOURS=0\n');
    const staleFromEnvFile = run('bash', [RESTORE_SCRIPT, dumpFile], {
      env: { ...scriptEnv, BACKUP_ENV_FILE: weakenEnv },
      timeout: 60_000,
    });
    assert.notEqual(staleFromEnvFile.status, 0, 'RESTORE_MAX_AGE_HOURS из .env игнорируется');
    assert.equal(readJson(reportFile).error, 'stale_backup');
    const forced = run('bash', [RESTORE_SCRIPT, dumpFile], {
      env: { ...scriptEnv, RESTORE_MAX_AGE_HOURS: '0' },
      timeout: 180_000,
    });
    assert.equal(forced.status, 0, `restore.sh (age=0): ${forced.stderr}`);
    assert.equal(readJson(reportFile).status, 'ok');
    assert.ok(readJson(reportFile).backup_age_seconds >= 3 * 24 * 3600 - 60);
    fs.writeFileSync(metaFile, metaOriginal);

    // 6. Нет метаданных — отказ, сверка невозможна.
    const noMeta = run('bash', [RESTORE_SCRIPT, dumpFile], {
      env: { ...scriptEnv, RESTORE_BACKUP_FILE: dumpFile },
      timeout: 60_000,
    });
    assert.equal(noMeta.status, 0); // метаданные на месте, контроль
    fs.renameSync(metaFile, `${metaFile}.hidden`);
    const missingMeta = run('bash', [RESTORE_SCRIPT, dumpFile], { env: scriptEnv, timeout: 60_000 });
    assert.notEqual(missingMeta.status, 0);
    assert.equal(readJson(reportFile).error, 'missing_meta');
    fs.renameSync(`${metaFile}.hidden`, metaFile);

    // 7. Пустой каталог — бэкап не найден.
    const emptyDir = path.join(tmp, 'empty-backups');
    fs.mkdirSync(emptyDir);
    const noBackup = run('bash', [RESTORE_SCRIPT], {
      env: { ...scriptEnv, BACKUP_DIR: emptyDir },
      timeout: 60_000,
    });
    assert.notEqual(noBackup.status, 0);
    assert.equal(readJson(path.join(emptyDir, 'last-restore.json')).error, 'no_backup');

    // 8. Некорректный лимит возраста — ошибка конфигурации.
    const badLimit = run('bash', [RESTORE_SCRIPT], {
      env: { ...scriptEnv, RESTORE_MAX_AGE_HOURS: 'abc' },
      timeout: 60_000,
    });
    assert.notEqual(badLimit.status, 0);
    assert.equal(readJson(reportFile).error, 'bad_age_limit');

    // 8b. Верхние границы лимитов: не переполняют bash-арифметику и не
    //     превращаются в отрицательные значения.
    const overAge = run('bash', [RESTORE_SCRIPT], {
      env: { ...scriptEnv, RESTORE_MAX_AGE_HOURS: '876001' },
      timeout: 60_000,
    });
    assert.notEqual(overAge.status, 0);
    assert.equal(readJson(reportFile).error, 'bad_age_limit');
    const hugeAge = run('bash', [RESTORE_SCRIPT], {
      env: { ...scriptEnv, RESTORE_MAX_AGE_HOURS: '18446744073709551616' },
      timeout: 60_000,
    });
    assert.notEqual(hugeAge.status, 0);
    assert.equal(readJson(reportFile).error, 'bad_age_limit');
    const overRto = run('bash', [RESTORE_SCRIPT], {
      env: { ...scriptEnv, RESTORE_RTO_SECONDS: '31536001' },
      timeout: 60_000,
    });
    assert.notEqual(overRto.status, 0);
    assert.equal(readJson(reportFile).error, 'bad_rto');
    const hugeRto = run('bash', [RESTORE_SCRIPT], {
      env: { ...scriptEnv, RESTORE_RTO_SECONDS: '18446744073709551616' },
      timeout: 60_000,
    });
    assert.notEqual(hugeRto.status, 0);
    assert.equal(readJson(reportFile).error, 'bad_rto');

    // 9. Параллельный запуск блокируется и не трогает отчёт.
    const reportBeforeLock = fs.readFileSync(reportFile, 'utf8');
    const holder = spawn('flock', [path.join(backupDir, '.restore.lock'), 'sleep', '2'], {
      stdio: 'ignore',
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const locked = run('bash', [RESTORE_SCRIPT], { env: scriptEnv, timeout: 60_000 });
    await new Promise((resolve) => holder.once('exit', resolve));
    assert.equal(locked.status, 75, 'параллельный запуск завершился с кодом 75');
    assert.match(locked.stderr, /уже выполняется/);
    assert.equal(fs.readFileSync(reportFile, 'utf8'), reportBeforeLock, 'lock не меняет отчёт');

    // 10. Остановленная БД: ошибка видна, отчёт failed, временных БД нет.
    const stop = compose(project, composeFile, ['stop', 'db'], { timeout: 60_000 });
    assert.equal(stop.status, 0);
    const dbDown = run('bash', [RESTORE_SCRIPT], { env: scriptEnv, timeout: 120_000 });
    assert.notEqual(dbDown.status, 0);
    const failedReport = readJson(reportFile);
    assert.equal(failedReport.status, 'failed');
    assert.equal(failedReport.error, 'verify', 'ошибка на проверке архива в остановленном контейнере');
    assert.match(
      dbDown.stderr,
      /service "db" is not running|Cannot connect to the Docker daemon|Error response from daemon/,
      'ошибка Docker видна в логе',
    );
    assert.match(fs.readFileSync(metricsFile, 'utf8'), /uyut_restore_last_run_success 0/);
    const start = compose(project, composeFile, ['start', 'db'], { timeout: 60_000 });
    assert.equal(start.status, 0);
    compose(project, composeFile, ['up', '-d', '--wait', 'db'], { timeout: 120_000 });

    // 11. После всех сбоев: временных БД нет, рабочая БД цела, история растёт.
    const leftoverFinal = psql(project, composeFile, 'postgres',
      "SELECT count(*) FROM pg_database WHERE datname LIKE 'uyut_restore_%';");
    assert.equal(leftoverFinal.stdout.trim(), '0', 'временные БД удалены после сбоев');
    const prodFinal = psql(project, composeFile, 'uyut', 'SELECT count(*) FROM requests;');
    assert.equal(prodFinal.stdout.trim(), '1', 'рабочая БД не изменена после сбоев');
    const historyFinal = fs.readFileSync(historyFile, 'utf8').trim().split('\n');
    assert.ok(historyFinal.length >= 5, 'каждый запуск записан в историю');
    assert.ok(historyFinal.some((line) => JSON.parse(line).status === 'failed'));
    assert.deepEqual(
      fs.readdirSync(backupDir).filter((name) => name.startsWith('.restore-')),
      [],
      'расшифрованные дампы удалены после сбоев',
    );

    // 11b. Сбой записи метрики не дублирует историю: успешный отчёт «ok» не
    //      должен остаться в журнале рядом со вторым «failed» за один запуск.
    const historyBeforeMetricsFailure = fs.readFileSync(historyFile, 'utf8').trim().split('\n').length;
    // Невалидный режим валит chmod уже после записи файла: проверяем и
    // единственную строку истории, и удаление старой success-метрики.
    const metricsFailure = run('bash', [RESTORE_SCRIPT, dumpFile], {
      env: { ...scriptEnv, RESTORE_METRICS_MODE: 'bad-mode' },
      timeout: 180_000,
    });
    assert.notEqual(metricsFailure.status, 0);
    const metricsFailureReport = readJson(reportFile);
    assert.equal(metricsFailureReport.status, 'failed');
    assert.equal(metricsFailureReport.error, 'metrics');
    assert.equal(fs.existsSync(metricsFile), false, 'старая success-метрика удалена');
    const historyAfterMetricsFailure = fs.readFileSync(historyFile, 'utf8').trim().split('\n');
    assert.equal(
      historyAfterMetricsFailure.length,
      historyBeforeMetricsFailure + 1,
      'сбой метрики добавил ровно одну строку истории',
    );
    assert.equal(JSON.parse(historyAfterMetricsFailure.at(-1)).error, 'metrics');

    // 12. Бэкап со старой схемой (до 0009/0010): нет consent_versions,
    // retention_policy и retention_state. Новый restore.sh обязан
    // восстановить его, а smoke — показать отсутствие, а не упасть на 42P01:
    // старые бэкапы хранятся 30 дней.
    const oldSchema = psql(
      project,
      composeFile,
      'uyut',
      `DROP TABLE consent_versions CASCADE;
       DROP TABLE retention_policy, retention_state CASCADE;
       DELETE FROM schema_migrations WHERE version IN ('9', '10');`,
    );
    assert.equal(oldSchema.status, 0, `schema до 0009: ${oldSchema.stderr}`);
    const oldBackupRun = run('bash', [BACKUP_SCRIPT], { env: scriptEnv, timeout: 120_000 });
    assert.equal(oldBackupRun.status, 0, `backup.sh (old schema): ${oldBackupRun.stderr}`);
    const oldDump = fs.readdirSync(backupDir)
      .filter((name) => name.endsWith('.dump.enc')).sort().pop();
    const oldRestore = run('bash', [RESTORE_SCRIPT, path.join(backupDir, oldDump)], {
      env: scriptEnv,
      timeout: 180_000,
    });
    assert.equal(oldRestore.status, 0, `restore.sh (old schema): ${oldRestore.stderr}`);
    const oldReport = readJson(reportFile);
    assert.equal(oldReport.status, 'ok');
    assert.equal(oldReport.smoke.consent_versions_present, 0);
    assert.equal(oldReport.smoke.consent_versions, null);
    assert.equal(oldReport.smoke.retention_policy_present, 0);
    assert.equal(oldReport.smoke.retention_policy, null);
    assert.equal(oldReport.smoke.retention_state_present, 0);
    assert.equal(oldReport.smoke.retention_state, null);
  },
);