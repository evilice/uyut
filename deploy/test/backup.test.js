// Integration-проверки ежедневного бэкапа (US-23/T-01):
// реальный PostgreSQL в Docker → pg_dump → сжатие/шифрование → проверка
// архива, метаданные, retention, блокировка, ненулевой код и метрика ошибки.
// Нужны docker compose, openssl, flock и стандартные coreutils.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = path.join(ROOT, 'deploy/backup.sh');
const HOST_TOOLS = ['bash', 'openssl', 'flock', 'sha256sum', 'stat', 'find', 'awk', 'sed', 'head', 'tail'];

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

function backupFiles(dir) {
  return fs.readdirSync(dir).filter((name) => name.endsWith('.dump.enc')).sort();
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test(
  'бэкап: fail-closed, если BACKUP_DIR на диске данных PostgreSQL',
  { skip: process.env.CI ? false : skipReason() },
  async (t) => {
    if (!fs.existsSync('/dev/shm')) {
      t.skip('/dev/shm недоступен');
      return;
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uyut-backup-h2-'));
    const shmDir = fs.mkdtempSync('/dev/shm/uyut-backup-h2-');
    if (fs.statSync(shmDir).dev === fs.statSync(ROOT).dev) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(shmDir, { recursive: true, force: true });
      t.skip('/dev/shm на том же устройстве, что проект');
      return;
    }
    const pgData = path.join(shmDir, 'pgdata');
    const backupDir = path.join(shmDir, 'backups');
    const keyFile = path.join(tmp, 'backup.key');
    const composeFile = path.join(tmp, 'compose.yml');
    const project = `uyut-backup-h2-${process.pid}-${randomBytes(3).toString('hex')}`;
    fs.mkdirSync(pgData);
    fs.mkdirSync(backupDir);
    assert.equal(fs.statSync(pgData).dev, fs.statSync(backupDir).dev, 'БД и бэкап на одном устройстве');
    assert.notEqual(fs.statSync(backupDir).dev, fs.statSync(ROOT).dev, 'проект на другом устройстве');
    fs.writeFileSync(keyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
    fs.writeFileSync(
      composeFile,
      `services:
  db:
    image: postgres:16-alpine
    command: sleep 300
    volumes:
      - ${pgData}:/var/lib/postgresql/data
`,
    );

    t.after(() => {
      compose(project, composeFile, ['down', '-v', '--remove-orphans'], {
        stdio: 'ignore',
        timeout: 120_000,
      });
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(shmDir, { recursive: true, force: true });
    });

    const up = compose(project, composeFile, ['up', '-d'], { timeout: 120_000 });
    assert.equal(up.status, 0, `docker compose up: ${up.stderr}`);

    const result = run('bash', [SCRIPT], {
      env: {
        ...process.env,
        BACKUP_DIR: backupDir,
        BACKUP_ALLOW_SAME_DEVICE: '0',
        BACKUP_ENCRYPTION_KEY_FILE: keyFile,
        BACKUP_COMPOSE_FILE: composeFile,
        BACKUP_COMPOSE_PROJECT: project,
        BACKUP_PG_SERVICE: 'db',
        BACKUP_ENV_FILE: path.join(tmp, 'missing.env'),
      },
      timeout: 30_000,
    });
    assert.notEqual(result.status, 0, 'бэкап на диске БД отклонён');
    const state = readJson(path.join(backupDir, 'last-status.json'));
    assert.equal(state.error, 'same_device');

    // Неизвестное устройство данных БД — тоже fail-closed, а не warning.
    const fakeBin = path.join(tmp, 'fake-bin');
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(path.join(fakeBin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const unknown = run('bash', [SCRIPT], {
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH}`,
        BACKUP_DIR: backupDir,
        BACKUP_ALLOW_SAME_DEVICE: '0',
        BACKUP_ALLOW_UNKNOWN_DB_DEVICE: '0',
        BACKUP_ENCRYPTION_KEY_FILE: keyFile,
        BACKUP_COMPOSE_FILE: composeFile,
        BACKUP_COMPOSE_PROJECT: project,
        BACKUP_PG_SERVICE: 'db',
        BACKUP_ENV_FILE: path.join(tmp, 'missing.env'),
      },
      timeout: 30_000,
    });
    assert.notEqual(unknown.status, 0, 'неизвестное устройство БД отклонено');
    assert.equal(readJson(path.join(backupDir, 'last-status.json')).error, 'db_device_unknown');
  },
);

test(
  'бэкап: шифрование, проверка архива, метаданные, retention, lock и ошибка',
  // В CI не пропускаем молча: если Docker/coreutils нет — шаг должен упасть.
  { skip: process.env.CI ? false : skipReason() },
  async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uyut-backup-test-'));
    const project = `uyut-backup-test-${process.pid}-${randomBytes(3).toString('hex')}`;
    const composeFile = path.join(tmp, 'compose.yml');
    const backupDir = path.join(tmp, 'backups');
    const keyFile = path.join(tmp, 'backup.key');
    const envFile = path.join(tmp, 'backup.env');
    const missingEnv = path.join(tmp, 'missing.env');

    fs.mkdirSync(backupDir, { mode: 0o755 });
    fs.chmodSync(backupDir, 0o755);
    fs.writeFileSync(keyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
    fs.chmodSync(keyFile, 0o600);
    fs.writeFileSync(envFile, 'POSTGRES_DB="uyut"\r\nPOSTGRES_USER=\'uyut\'\r\n');
    fs.writeFileSync(
      composeFile,
      `services:
  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_DB: uyut
      POSTGRES_USER: uyut
      POSTGRES_PASSWORD: test-password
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
      BACKUP_RETENTION_DAYS: '30',
      BACKUP_ENCRYPTION_KEY_FILE: keyFile,
      BACKUP_COMPOSE_FILE: composeFile,
      BACKUP_COMPOSE_PROJECT: project,
      BACKUP_PG_SERVICE: 'db',
      BACKUP_ENV_FILE: missingEnv,
    };
    const keyValue = fs.readFileSync(keyFile, 'utf8').trim();

    t.after(() => {
      compose(project, composeFile, ['down', '-v', '--remove-orphans'], {
        stdio: 'ignore',
        timeout: 120_000,
      });
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    // cron запускает ./deploy/backup.sh, значит executable bit обязателен.
    assert.ok(fs.statSync(SCRIPT).mode & 0o111, 'deploy/backup.sh исполняемый');

    const up = compose(project, composeFile, ['up', '-d', '--wait', 'db'], {
      timeout: 180_000,
    });
    assert.equal(up.status, 0, `docker compose up: ${up.stderr}`);

    const seed = compose(
      project,
      composeFile,
      [
        'exec',
        '-T',
        'db',
        'psql',
        '-v',
        'ON_ERROR_STOP=1',
        '-U',
        'uyut',
        '-d',
        'uyut',
        '-c',
        'CREATE TABLE backup_probe (id integer PRIMARY KEY, note text);',
        '-c',
        "INSERT INTO backup_probe VALUES (1, 'ok');",
      ],
      { timeout: 60_000 },
    );
    assert.equal(seed.status, 0, `psql seed: ${seed.stderr}`);

    // 1. Успешный бэкап.
    const first = run('bash', [SCRIPT], { env: scriptEnv, timeout: 120_000 });
    assert.equal(first.status, 0, `backup.sh: ${first.stderr}`);

    let dumps = backupFiles(backupDir);
    assert.equal(dumps.length, 1, 'создан один бэкап');
    const dump = path.join(backupDir, dumps[0]);
    const metaFile = `${dump}.json`;
    assert.ok(fs.existsSync(metaFile), 'метаданные бэкапа записаны');
    assert.equal(fs.statSync(dump).mode & 0o777, 0o600, 'дамп доступен только owner');
    assert.equal(fs.statSync(metaFile).mode & 0o777, 0o600, 'метаданные доступны только owner');
    assert.equal(fs.statSync(backupDir).mode & 0o777, 0o700, 'каталог доступен только owner');

    const meta = readJson(metaFile);
    assert.equal(meta.status, 'ok');
    assert.equal(meta.exit_code, 0);
    assert.equal(meta.file, path.basename(dump));
    assert.equal(meta.size_bytes, fs.statSync(dump).size);
    assert.equal(
      meta.sha256,
      createHash('sha256').update(fs.readFileSync(dump)).digest('hex'),
    );
    assert.match(meta.started_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.match(meta.finished_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.ok(meta.duration_seconds >= 0);

    // 2. Файл действительно расшифровывается и является валидным pg_dump.
    const plain = run(
      'openssl',
      [
        'enc',
        '-d',
        '-aes-256-cbc',
        '-pbkdf2',
        '-iter',
        '200000',
        '-pass',
        `file:${keyFile}`,
        '-in',
        dump,
      ],
      { encoding: null },
    );
    assert.equal(plain.status, 0, `openssl -d: ${plain.stderr?.toString()}`);
    const listing = compose(
      project,
      composeFile,
      ['exec', '-T', 'db', 'pg_restore', '--list'],
      { input: plain.stdout, timeout: 60_000 },
    );
    assert.equal(listing.status, 0, `pg_restore --list: ${listing.stderr}`);
    assert.match(listing.stdout, /backup_probe/, 'архив содержит строку таблицы');

    // 3. Состояние и метрика успеха.
    const stateFile = path.join(backupDir, 'last-status.json');
    const metricsFile = path.join(backupDir, 'backup.prom');
    const successFile = path.join(backupDir, 'last-success.epoch');
    assert.equal(readJson(stateFile).status, 'ok');
    assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(metricsFile).mode & 0o777, 0o600);
    const lastSuccess = Number(fs.readFileSync(successFile, 'utf8').trim());
    assert.ok(Number.isInteger(lastSuccess) && lastSuccess > 0);
    const metrics = fs.readFileSync(metricsFile, 'utf8');
    assert.match(metrics, /uyut_backup_last_run_success 1/);
    assert.match(metrics, /uyut_backup_last_exit_code 0/);
    assert.match(metrics, new RegExp(`uyut_backup_last_size_bytes ${meta.size_bytes}`));

    // 4. Секреты не попадают ни в stdout, ни в stderr.
    for (const output of [first.stdout, first.stderr]) {
      assert.equal(output.includes(keyValue), false, 'ключ не попал в вывод');
      assert.equal(output.includes('test-password'), false, 'пароль не попал в вывод');
      assert.equal(output.includes('DATABASE_URL'), false, 'DATABASE_URL не попал в вывод');
    }

    // 5. Retention: старые файлы удаляются, свежие и служебные остаются.
    const oldDump = path.join(backupDir, 'uyut-20000101T000000Z.dump.enc');
    const oldMeta = `${oldDump}.json`;
    fs.writeFileSync(oldDump, 'old');
    fs.writeFileSync(oldMeta, '{}');
    const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldDump, fortyDaysAgo, fortyDaysAgo);
    fs.utimesSync(oldMeta, fortyDaysAgo, fortyDaysAgo);

    const second = run('bash', [SCRIPT], { env: scriptEnv, timeout: 120_000 });
    assert.equal(second.status, 0, `второй backup.sh: ${second.stderr}`);
    assert.equal(fs.existsSync(oldDump), false, 'старый дамп удалён');
    assert.equal(fs.existsSync(oldMeta), false, 'старые метаданные удалены');
    assert.equal(backupFiles(backupDir).length, 2, 'свежие бэкапы не тронуты');
    assert.ok(fs.existsSync(metricsFile));
    assert.ok(fs.existsSync(stateFile));
    assert.ok(fs.existsSync(successFile));

    // 6. Параллельный запуск блокируется и не трогает состояние.
    const stateBeforeLock = fs.readFileSync(stateFile, 'utf8');
    const metricsBeforeLock = fs.readFileSync(metricsFile, 'utf8');
    const holder = spawn('flock', [path.join(backupDir, '.backup.lock'), 'sleep', '2'], {
      stdio: 'ignore',
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const locked = run('bash', [SCRIPT], { env: scriptEnv, timeout: 30_000 });
    // flock запускает sleep дочерним процессом и держит lock до его выхода;
    // дожидаемся освобождения, чтобы следующий сценарий не поймал lock.
    await new Promise((resolve) => holder.once('exit', resolve));
    assert.equal(locked.status, 75, 'второй запуск завершился с кодом 75');
    assert.match(locked.stderr, /уже выполняется/);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), stateBeforeLock, 'lock не меняет last-status');
    assert.equal(fs.readFileSync(metricsFile, 'utf8'), metricsBeforeLock, 'lock не меняет метрику');

    // 7. Некорректный retention (включая ведущие нули) не удаляет бэкапы.
    const beforeBadRetention = backupFiles(backupDir).length;
    for (const retention of ['00', '000']) {
      const badRetention = run('bash', [SCRIPT], {
        env: { ...scriptEnv, BACKUP_RETENTION_DAYS: retention },
        timeout: 30_000,
      });
      assert.notEqual(badRetention.status, 0, `retention=${retention}`);
      assert.equal(readJson(stateFile).error, 'bad_retention');
      assert.equal(
        backupFiles(backupDir).length,
        beforeBadRetention,
        `бэкапы не удалены при retention=${retention}`,
      );
    }

    // 8. Ведущие нули не превращаются в восьмеричное число: 030 = 30, 08 = 8.
    const makeOld = (days, suffix) => {
      const file = path.join(backupDir, `uyut-20010101T0000${suffix}Z.dump.enc`);
      fs.writeFileSync(file, 'old');
      const stamp = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      fs.utimesSync(file, stamp, stamp);
      return file;
    };
    const day25 = makeOld(25, '25');
    const day35 = makeOld(35, '35');
    const thirtyDays = run('bash', [SCRIPT], {
      env: { ...scriptEnv, BACKUP_RETENTION_DAYS: '030' },
      timeout: 120_000,
    });
    assert.equal(thirtyDays.status, 0, `retention=030: ${thirtyDays.stderr}`);
    assert.equal(fs.existsSync(day25), true, '030 = 30 дней: 25-дневный файл сохранён');
    assert.equal(fs.existsSync(day35), false, '030 = 30 дней: 35-дневный файл удалён');

    const day7 = makeOld(7, '07');
    const day10 = makeOld(10, '10');
    const eightDays = run('bash', [SCRIPT], {
      env: { ...scriptEnv, BACKUP_RETENTION_DAYS: '08' },
      timeout: 120_000,
    });
    assert.equal(eightDays.status, 0, `retention=08: ${eightDays.stderr}`);
    assert.equal(fs.existsSync(day7), true, '08 = 8 дней: 7-дневный файл сохранён');
    assert.equal(fs.existsSync(day10), false, '08 = 8 дней: 10-дневный файл удалён');

    // 9. Ошибка compose exec → ненулевой код, last-status и метрика, без partial.
    const snapshotSuccess = fs.readFileSync(successFile, 'utf8');
    const failed = run('bash', [SCRIPT], {
      env: { ...scriptEnv, BACKUP_PG_SERVICE: 'missing_service' },
      timeout: 60_000,
    });
    assert.notEqual(failed.status, 0, 'ошибка дампа даёт ненулевой код');
    const failedState = readJson(stateFile);
    assert.equal(failedState.status, 'failed', `stderr: ${failed.stderr}`);
    assert.equal(failedState.error, 'dump');
    assert.notEqual(failedState.exit_code, 0);
    const failedMetrics = fs.readFileSync(metricsFile, 'utf8');
    assert.match(failedMetrics, /uyut_backup_last_run_success 0/);
    assert.match(failedMetrics, /uyut_backup_last_success_timestamp_seconds \d+/);
    assert.equal(
      fs.readFileSync(successFile, 'utf8'),
      snapshotSuccess,
      'ошибка не сбрасывает время последнего успеха',
    );
    assert.deepEqual(
      fs.readdirSync(backupDir).filter((name) => name.endsWith('.partial')),
      [],
      'partial-файл удалён',
    );

    // 10. .env с кавычками/CR: POSTGRES_* для строки лога читаются без мусора.
    const envOnly = { ...scriptEnv, BACKUP_ENV_FILE: envFile };
    delete envOnly.POSTGRES_DB;
    delete envOnly.POSTGRES_USER;
    const fromEnv = run('bash', [SCRIPT], { env: envOnly, timeout: 120_000 });
    assert.equal(fromEnv.status, 0, `backup.sh с .env: ${fromEnv.stderr}`);
    assert.match(fromEnv.stdout, /backup: start db=uyut /);

    // 10b. Метрику можно вынести из каталога 700 и открыть для textfile collector.
    const metricsDir = path.join(tmp, 'metrics');
    fs.mkdirSync(metricsDir, { mode: 0o755 });
    const externalMetrics = path.join(metricsDir, 'uyut_backup.prom');
    const external = run('bash', [SCRIPT], {
      env: {
        ...scriptEnv,
        BACKUP_METRICS_FILE: externalMetrics,
        BACKUP_METRICS_MODE: '644',
      },
      timeout: 120_000,
    });
    assert.equal(external.status, 0, `backup.sh с внешней метрикой: ${external.stderr}`);
    assert.equal(fs.statSync(externalMetrics).mode & 0o777, 0o644);
    assert.match(fs.readFileSync(externalMetrics, 'utf8'), /uyut_backup_last_run_success 1/);

    // 11. Тот же диск без явного разрешения — ошибка, а не тихий бэкап на root FS.
    const sameDeviceDir = fs.mkdtempSync(path.join(ROOT, '.backup-same-device-'));
    t.after(() => fs.rmSync(sameDeviceDir, { recursive: true, force: true }));
    const sameDevice = run('bash', [SCRIPT], {
      env: {
        ...scriptEnv,
        BACKUP_DIR: sameDeviceDir,
        BACKUP_ALLOW_SAME_DEVICE: '0',
      },
      timeout: 30_000,
    });
    assert.notEqual(sameDevice.status, 0);
    assert.equal(readJson(path.join(sameDeviceDir, 'last-status.json')).error, 'same_device');

    // 12. Ключ: пустой, короткий, пустая/короткая первая строка, лишние строки,
    //     слабые права. OpenSSL читает только первую строку, её и проверяем.
    const validKey = `${randomBytes(32).toString('hex')}\n`;
    fs.writeFileSync(keyFile, '');
    const emptyKey = run('bash', [SCRIPT], { env: scriptEnv, timeout: 30_000 });
    assert.notEqual(emptyKey.status, 0);
    assert.equal(readJson(stateFile).error, 'missing_key');

    fs.writeFileSync(keyFile, 'short\n');
    const shortKey = run('bash', [SCRIPT], { env: scriptEnv, timeout: 30_000 });
    assert.notEqual(shortKey.status, 0);
    assert.equal(readJson(stateFile).error, 'weak_key');

    fs.writeFileSync(keyFile, `\n${randomBytes(32).toString('hex')}\n`);
    const emptyFirstLine = run('bash', [SCRIPT], { env: scriptEnv, timeout: 30_000 });
    assert.notEqual(emptyFirstLine.status, 0);
    assert.equal(readJson(stateFile).error, 'weak_key');

    fs.writeFileSync(keyFile, `short\n${randomBytes(32).toString('hex')}\n`);
    const shortFirstLine = run('bash', [SCRIPT], { env: scriptEnv, timeout: 30_000 });
    assert.notEqual(shortFirstLine.status, 0);
    assert.equal(readJson(stateFile).error, 'weak_key');

    fs.writeFileSync(keyFile, `${randomBytes(32).toString('hex')}\nother\n`);
    const extraLine = run('bash', [SCRIPT], { env: scriptEnv, timeout: 30_000 });
    assert.notEqual(extraLine.status, 0);
    assert.equal(readJson(stateFile).error, 'key_format');

    fs.writeFileSync(keyFile, validKey);
    fs.chmodSync(keyFile, 0o644);
    const weakMode = run('bash', [SCRIPT], { env: scriptEnv, timeout: 30_000 });
    assert.notEqual(weakMode.status, 0);
    assert.equal(readJson(stateFile).error, 'key_permissions');
    fs.chmodSync(keyFile, 0o600);

    // 12b. Чужой владелец ключа — отказ (fake stat возвращает другой UID).
    const realStat = run('sh', ['-c', 'command -v stat']).stdout.trim();
    const ownerBin = path.join(tmp, 'owner-bin');
    fs.mkdirSync(ownerBin);
    fs.writeFileSync(
      path.join(ownerBin, 'stat'),
      `#!/bin/sh\nif [ "$1" = "-c" ] && [ "$2" = "%u" ]; then echo 999999; exit 0; fi\nexec ${realStat} "$@"\n`,
      { mode: 0o755 },
    );
    const ownerFail = run('bash', [SCRIPT], {
      env: { ...scriptEnv, PATH: `${ownerBin}:${process.env.PATH}` },
      timeout: 30_000,
    });
    assert.notEqual(ownerFail.status, 0);
    assert.equal(readJson(stateFile).error, 'key_owner');

    // 13. Падение find в retention — ошибка, старый файл не удаляется молча.
    const realFind = run('sh', ['-c', 'command -v find']).stdout.trim();
    const findBin = path.join(tmp, 'find-bin');
    fs.mkdirSync(findBin);
    fs.writeFileSync(
      path.join(findBin, 'find'),
      `#!/bin/sh\ncase "$*" in\n  *".partial"*) exec ${realFind} "$@" ;;\n  *"dump.enc"*) exit 1 ;;\n  *) exec ${realFind} "$@" ;;\nesac\n`,
      { mode: 0o755 },
    );
    const oldRetention = makeOld(40, 'oldfind');
    const findFail = run('bash', [SCRIPT], {
      env: { ...scriptEnv, PATH: `${findBin}:${process.env.PATH}` },
      timeout: 120_000,
    });
    assert.notEqual(findFail.status, 0);
    assert.equal(readJson(stateFile).error, 'retention');
    assert.equal(fs.existsSync(oldRetention), true, 'старый файл не удалён при ошибке find');

    // 13b. Учение «диск заполнен» (US-23/T-06): запись дампа обрывается по
    //      лимиту размера файла (ulimit -f) — эффект как при ENOSPC: ненулевой
    //      код, error=dump, partial удалён, success=0, время успеха не сброшено.
    const bulk = compose(
      project,
      composeFile,
      [
        'exec',
        '-T',
        'db',
        'psql',
        '-v',
        'ON_ERROR_STOP=1',
        '-U',
        'uyut',
        '-d',
        'uyut',
        '-c',
        'CREATE TABLE disk_full_probe AS SELECT g AS id, md5(random()::text) AS a, md5(random()::text) AS b FROM generate_series(1, 3000) g;',
      ],
      { timeout: 60_000 },
    );
    assert.equal(bulk.status, 0, `seed disk_full_probe: ${bulk.stderr}`);
    const successBeforeFull = fs.readFileSync(successFile, 'utf8');
    const full = run('bash', ['-c', 'ulimit -f 8; exec bash "$0"', SCRIPT], {
      env: scriptEnv,
      timeout: 120_000,
    });
    assert.notEqual(full.status, 0, 'переполнение диска даёт ненулевой код');
    assert.equal(readJson(stateFile).error, 'dump', `stderr: ${full.stderr}`);
    const fullMetrics = fs.readFileSync(metricsFile, 'utf8');
    assert.match(fullMetrics, /uyut_backup_last_run_success 0/);
    assert.match(
      fullMetrics,
      new RegExp(`uyut_backup_last_success_timestamp_seconds ${successBeforeFull.trim()}`),
      'время последнего успеха не сброшено — алерт увидит staleness',
    );
    assert.equal(
      fs.readFileSync(successFile, 'utf8'),
      successBeforeFull,
      'ошибка не сбрасывает время последнего успеха',
    );
    assert.deepEqual(
      fs.readdirSync(backupDir).filter((name) => name.endsWith('.partial')),
      [],
      'partial-файл удалён',
    );

    // 14. Реальный сбой pg_dump: удалённая БД. Контейнер жив, но дампа нет.
    const drop = compose(
      project,
      composeFile,
      ['exec', '-T', 'db', 'psql', '-U', 'uyut', '-d', 'postgres', '-c', 'DROP DATABASE uyut WITH (FORCE);'],
      { timeout: 60_000 },
    );
    assert.equal(drop.status, 0, `dropdb: ${drop.stderr}`);
    const pgDumpFail = run('bash', [SCRIPT], { env: scriptEnv, timeout: 60_000 });
    assert.notEqual(pgDumpFail.status, 0, 'pg_dump по удалённой БД даёт ненулевой код');
    assert.equal(readJson(stateFile).error, 'dump');
    assert.match(pgDumpFail.stderr, /pg_dump/, 'ошибка пришла от pg_dump, а не от compose');
  },
);
