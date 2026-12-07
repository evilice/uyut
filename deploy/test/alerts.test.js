// Integration-проверки контура алертов (US-23/T-05): пороги, дедупликация,
// cooldown, восстановление, каналы MAX (outbox/прямой) и Telegram,
// безопасность (секреты не в argv/логах/метриках), конфигурация и lock.
//
// docker/curl подменяются стабами (записывают вызовы, отдают canned-ответы);
// рендер текста стаб docker выполняет настоящим node из packages/max —
// проверяется связка bash → node-каталог. SQL из enqueue проверяется на
// реальном PostgreSQL (миграции + INSERT), как в backup/restore-тестах.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = path.join(ROOT, 'deploy/alerts.sh');
const HOST_TOOLS = ['bash', 'curl', 'flock', 'awk', 'sed', 'grep', 'df', 'stat', 'find', 'wc'];

const FAKE_METRICS_TOKEN = 'test-metrics-token-0123456789';
const FAKE_MAX_TOKEN = 'fake-max-bot-token';
const FAKE_MAX_CHAT = '9988776655';
const FAKE_TG_TOKEN = '123456:fake-telegram-token';
const FAKE_TG_CHAT = '-10099887766';

function commandExists(command) {
  return spawnSync('sh', ['-c', `command -v "${command}"`], { stdio: 'ignore' }).status === 0;
}

function skipReason() {
  for (const tool of HOST_TOOLS) {
    if (!commandExists(tool)) return `нет ${tool}`;
  }
  if (!commandExists('docker')) return 'нет docker';
  return false;
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
}

// Prometheus-текст /api/metrics (US-23/T-04): стаб docker отдаёт его целиком
// (scrape выполняется настоящим node-кодом скрипта с подменённым fetch).
function metricsText({
  dbOk = 1,
  heartbeatAge = 20,
  lag = 0,
  dead = 0,
  maxErrorEvents = '',
  auditErrors = '',
  retentionSuccess = null,
  retentionAge = null,
} = {}) {
  const lines = [`uyut_metrics_db_ok ${dbOk}`];
  if (dbOk === 1) {
    lines.push(
      'uyut_outbox_pending 0',
      'uyut_outbox_failed 0',
      `uyut_outbox_dead ${dead}`,
      `uyut_outbox_oldest_pending_age_seconds ${lag}`,
      'uyut_audit_events 10',
    );
    if (heartbeatAge !== null) {
      lines.push(`uyut_worker_heartbeat_age_seconds ${heartbeatAge}`);
    }
    if (maxErrorEvents) lines.push(maxErrorEvents);
    if (auditErrors) lines.push(auditErrors);
    if (retentionSuccess !== null) {
      lines.push(`uyut_retention_last_run_success ${retentionSuccess}`);
    }
    if (retentionAge !== null) {
      lines.push(`uyut_retention_last_run_age_seconds ${retentionAge}`);
    }
  }
  lines.push(
    'uyut_disk_total_bytes 20000000000',
    'uyut_disk_available_bytes 15000000000',
  );
  return `${lines.join('\n')}\n`;
}

function backupProm({ success = 1, lastSuccessEpoch }) {
  const ts = lastSuccessEpoch ?? Math.floor(Date.now() / 1000) - 3600;
  return [
    `uyut_backup_last_run_success ${success}`,
    'uyut_backup_last_run_timestamp_seconds 1700000000',
    'uyut_backup_last_duration_seconds 2',
    'uyut_backup_last_size_bytes 52384',
    'uyut_backup_last_exit_code 0',
    `uyut_backup_last_success_timestamp_seconds ${ts}`,
    'uyut_backup_last_success_age_seconds 3600',
    '',
  ].join('\n');
}

function restoreProm({ success = 1, runEpoch }) {
  const ts = runEpoch ?? Math.floor(Date.now() / 1000) - 86400;
  return [
    `uyut_restore_last_run_success ${success}`,
    `uyut_restore_last_run_timestamp_seconds ${ts}`,
    'uyut_restore_last_duration_seconds 4',
    'uyut_restore_last_exit_code 0',
    'uyut_restore_backup_age_seconds 3600',
    '',
  ].join('\n');
}

const DOCKER_STUB = `#!/bin/sh
printf 'docker %s\\n' "$*" >> "$FAKE_CALLS_LOG"
while [ $# -gt 0 ]; do
  if [ "$1" = "exec" ]; then shift; break; fi
  shift
done
while [ $# -gt 0 ]; do
  case "$1" in -T|-e) shift; continue ;; esac
  break
done
service="\${1:-}"; shift 2>/dev/null || true
case "$service" in
  app)
    if [ "\${1:-}" = "node" ]; then
      shift
      # render: node -e SCRIPT CODE KIND SEV — настоящий каталог packages/max.
      if [ "$#" -ge 4 ]; then
        if [ -n "\${FAKE_RENDER_EXIT:-}" ]; then exit "$FAKE_RENDER_EXIT"; fi
        exec node "$@"
      fi
      # scrape: node -e SCRIPT — настоящий код скрипта, fetch подменён
      # preload-модулем; токен идёт через stdin, argv пишется в журнал.
      if [ -n "\${FAKE_FETCH_PRELOAD:-}" ]; then
        exec node --import "$FAKE_FETCH_PRELOAD" "$@"
      fi
      IFS= read -r token || true
      cat "$FAKE_METRICS_FILE" 2>/dev/null
      exit "\${FAKE_METRICS_EXIT:-0}"
    fi
    IFS= read -r token || true
    cat "$FAKE_METRICS_FILE" 2>/dev/null
    exit "\${FAKE_METRICS_EXIT:-0}"
    ;;
  db)
    cat >> "$FAKE_SQL_LOG"
    exit "\${FAKE_PSQL_EXIT:-0}"
    ;;
esac
exit 0
`;

// Preload для настоящего scrape-кода: подменяет fetch, пишет argv процесса
// и полученные заголовки — проверка «токен не в argv, а в stdin/заголовке».
const FETCH_PRELOAD = `import fs from 'node:fs';
fs.appendFileSync(process.env.FAKE_ARGV_LOG, JSON.stringify(process.argv) + '\\n');
globalThis.fetch = async (url, options = {}) => {
  fs.appendFileSync(
    process.env.FAKE_FETCH_LOG,
    JSON.stringify({ url, headers: options.headers ?? {} }) + '\\n',
  );
  const ok = (process.env.FAKE_METRICS_EXIT ?? '0') === '0';
  const body = ok ? fs.readFileSync(process.env.FAKE_METRICS_FILE, 'utf8') : '';
  return { ok, status: ok ? 200 : 404, text: async () => body };
};
`;

const CURL_STUB = `#!/bin/sh
printf 'curl %s\\n' "$*" >> "$FAKE_CALLS_LOG"
config="$(cat)"
printf -- '---CALL---\\n%s\\n' "$config" >> "$FAKE_CURL_LOG"
out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then out="$a"; fi
  prev="$a"
done
tg_default='{"ok":true}'
max_default='{"success":true}'
case "$config" in
  *api.telegram.org*)
    status="\${FAKE_TELEGRAM_STATUS:-200}"
    body="\${FAKE_TELEGRAM_BODY:-$tg_default}"
    ;;
  *)
    status="\${FAKE_MAX_STATUS:-200}"
    body="\${FAKE_MAX_BODY:-$max_default}"
    ;;
esac
if [ -n "$out" ]; then printf '%s' "$body" > "$out"; fi
printf '%s' "$status"
exit 0
`;

// df: по умолчанию настоящий (через FAKE_REAL_DF), FAKE_DF_FAIL=1 — сбой.
const DF_STUB = `#!/bin/sh
if [ "\${FAKE_DF_FAIL:-0}" = "1" ]; then exit 1; fi
exec "$FAKE_REAL_DF" "$@"
`;

// Окружение прогона: стабы в PATH, фиктивные секреты, изолированные каталоги.
function setup(t, { metrics = metricsText(), backup = backupProm({}), restore = restoreProm({}) } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uyut-alerts-test-'));
  const fakeBin = path.join(tmp, 'fake-bin');
  const stateDir = path.join(tmp, 'state');
  const backupDir = path.join(tmp, 'backups');
  fs.mkdirSync(fakeBin);
  fs.mkdirSync(stateDir);
  fs.mkdirSync(backupDir);
  fs.writeFileSync(path.join(fakeBin, 'docker'), DOCKER_STUB, { mode: 0o755 });
  fs.writeFileSync(path.join(fakeBin, 'curl'), CURL_STUB, { mode: 0o755 });
  const realDf = spawnSync('sh', ['-c', 'command -v df'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(fakeBin, 'df'), DF_STUB, { mode: 0o755 });
  const fetchPreload = path.join(tmp, 'fake-fetch.mjs');
  fs.writeFileSync(fetchPreload, FETCH_PRELOAD);
  const fetchLog = path.join(tmp, 'fetch.log');
  const argvLog = path.join(tmp, 'argv.log');
  fs.writeFileSync(fetchLog, '');
  fs.writeFileSync(argvLog, '');
  const metricsFile = path.join(tmp, 'metrics.prom');
  fs.writeFileSync(metricsFile, metrics);
  if (backup !== null) fs.writeFileSync(path.join(backupDir, 'backup.prom'), backup);
  if (restore !== null) fs.writeFileSync(path.join(backupDir, 'restore.prom'), restore);
  const callsLog = path.join(tmp, 'calls.log');
  const sqlLog = path.join(tmp, 'sql.log');
  const curlLog = path.join(tmp, 'curl.log');
  fs.writeFileSync(callsLog, '');
  fs.writeFileSync(sqlLog, '');
  fs.writeFileSync(curlLog, '');

  const env = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH}`,
    ALERT_ENV_FILE: path.join(tmp, 'missing.env'),
    ALERT_STATE_DIR: stateDir,
    ALERT_COMPOSE_FILE: path.join(tmp, 'compose.yml'),
    ALERT_COMPOSE_PROJECT: 'uyut-alerts-test',
    BACKUP_DIR: backupDir,
    METRICS_TOKEN: FAKE_METRICS_TOKEN,
    MAX_BOT_TOKEN: FAKE_MAX_TOKEN,
    MAX_CHAT_ID: FAKE_MAX_CHAT,
    TELEGRAM_BOT_TOKEN: FAKE_TG_TOKEN,
    TELEGRAM_CHAT_ID: FAKE_TG_CHAT,
    ALERT_DISK_MIN_PERCENT: '1',
    FAKE_METRICS_FILE: metricsFile,
    FAKE_CALLS_LOG: callsLog,
    FAKE_SQL_LOG: sqlLog,
    FAKE_CURL_LOG: curlLog,
    FAKE_REAL_DF: realDf,
    FAKE_FETCH_PRELOAD: fetchPreload,
    FAKE_FETCH_LOG: fetchLog,
    FAKE_ARGV_LOG: argvLog,
  };

  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  return {
    tmp,
    env,
    stateDir,
    backupDir,
    metricsFile,
    callsLog,
    sqlLog,
    curlLog,
    runAlerts(extraEnv = {}) {
      return run('bash', [SCRIPT], { env: { ...env, ...extraEnv }, timeout: 60_000 });
    },
    setMetrics(text) {
      fs.writeFileSync(metricsFile, text);
    },
    setBackup(text) {
      if (text === null) fs.rmSync(path.join(backupDir, 'backup.prom'), { force: true });
      else fs.writeFileSync(path.join(backupDir, 'backup.prom'), text);
    },
    setRestore(text) {
      if (text === null) fs.rmSync(path.join(backupDir, 'restore.prom'), { force: true });
      else fs.writeFileSync(path.join(backupDir, 'restore.prom'), text);
    },
    calls() {
      return fs.readFileSync(callsLog, 'utf8');
    },
    fetchLog() {
      return fs.readFileSync(fetchLog, 'utf8');
    },
    argvLog() {
      return fs.readFileSync(argvLog, 'utf8');
    },
    sql() {
      return fs.readFileSync(sqlLog, 'utf8');
    },
    curlCalls() {
      const raw = fs.readFileSync(curlLog, 'utf8');
      return raw.split('---CALL---\n').filter((block) => block.trim() !== '');
    },
    stateFile(code) {
      return path.join(stateDir, `${code}.state`);
    },
    prom() {
      return fs.readFileSync(path.join(stateDir, 'alerts.prom'), 'utf8');
    },
  };
}

function assertNoSecrets(text, label) {
  for (const secret of [FAKE_METRICS_TOKEN, FAKE_MAX_TOKEN, FAKE_TG_TOKEN, FAKE_MAX_CHAT, FAKE_TG_CHAT]) {
    assert.equal(text.includes(secret), false, `${label}: утечка ${secret.slice(0, 6)}…`);
  }
}

test('алерты: исполняемый файл и синтаксис', { skip: skipReason() }, () => {
  assert.ok(fs.statSync(SCRIPT).mode & 0o111, 'deploy/alerts.sh исполняемый');
  const syntax = run('bash', ['-n', SCRIPT]);
  assert.equal(syntax.status, 0, syntax.stderr);
});

test('алерты: здоровая система — нет отправок, firing=0, метрики записаны', { skip: skipReason() }, (t) => {
  const h = setup(t);
  const result = h.runAlerts();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(h.sql(), '', 'enqueue не вызывался');
  assert.deepEqual(h.curlCalls(), [], 'прямых отправок нет');
  const prom = h.prom();
  assert.match(prom, /uyut_alerts_firing 0/);
  assert.match(prom, /uyut_alerts_last_run_success 1/);
  assert.match(prom, /uyut_alerts_scrape_ok 1/);
  assert.match(result.stdout, /alerts: run ok firing=0/);
  assertNoSecrets(result.stdout + result.stderr, 'вывод');
  assertNoSecrets(prom, 'alerts.prom');
});

test('алерты: БД недоступна — db_unavailable напрямую в MAX и Telegram, не через outbox', { skip: skipReason() }, (t) => {
  const h = setup(t, { metrics: metricsText({ dbOk: 0 }) });
  const result = h.runAlerts();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(h.sql(), '', 'при мёртвой БД enqueue невозможен');
  const calls = h.curlCalls();
  assert.equal(calls.length, 2, 'MAX direct + Telegram');
  assert.ok(calls.some((c) => c.includes('platform-api2.max.ru')), 'MAX direct');
  assert.ok(calls.some((c) => c.includes('api.telegram.org')), 'Telegram');
  for (const call of calls) {
    assert.ok(call.includes('db_unavailable'), 'код в тексте');
    assert.ok(call.includes('БД недоступна'), 'actionable-текст из каталога');
    assert.ok(call.includes('docs/alerts-runbook.md'), 'ссылка на runbook');
  }
  assert.ok(fs.existsSync(h.stateFile('db_unavailable')), 'состояние firing записано');
  assert.match(result.stdout, /fire code=db_unavailable severity=critical channel=max_direct result=ok/);
  assert.match(h.prom(), /uyut_alerts_delivered_total\{channel="max_direct"\} 1/);
  assert.match(h.prom(), /uyut_alerts_delivered_total\{channel="telegram"\} 1/);
  assert.match(h.prom(), /uyut_alerts_firing 1/);
});

test('алерты: worker остановлен — worker_stopped напрямую (heartbeat не свежий)', { skip: skipReason() }, (t) => {
  const h = setup(t, { metrics: metricsText({ heartbeatAge: 600 }) });
  const result = h.runAlerts();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(h.sql(), '');
  const calls = h.curlCalls();
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.includes('worker_stopped')));
  assert.match(result.stdout, /fire code=worker_stopped severity=critical channel=max_direct/);
});

test('алерты: heartbeat никогда не писали — worker_stopped', { skip: skipReason() }, (t) => {
  const metrics = metricsText().replace(/^uyut_worker_heartbeat_age_seconds .*$/m, '');
  const h = setup(t, { metrics });
  const result = h.runAlerts();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /fire code=worker_stopped/);
});

test('алерты: бэкап старше RPO — alert.raised в outbox + Telegram; дедупликация и cooldown', { skip: skipReason() }, async (t) => {
  const oldEpoch = Math.floor(Date.now() / 1000) - 30 * 3600;
  const h = setup(t, { backup: backupProm({ lastSuccessEpoch: oldEpoch }) });

  // 1. Первый прогон: enqueue + Telegram.
  const first = h.runAlerts();
  assert.equal(first.status, 0, first.stderr);
  const sql = h.sql();
  assert.match(sql, /INSERT INTO outbox_events/);
  assert.match(sql, /'alert\.raised', 1/);
  assert.match(sql, /"code":"backup_old","severity":"critical"/);
  assert.match(sql, /'alert\.raised:backup_old:\d+'/);
  assert.match(sql, /ON CONFLICT \(dedupe_key\) DO NOTHING/);
  const calls = h.curlCalls();
  assert.equal(calls.length, 1, 'MAX через outbox — прямой отправки нет');
  assert.ok(calls[0].includes('api.telegram.org'));
  assert.ok(calls[0].includes('backup_old'));
  assert.match(first.stdout, /channel=max_outbox result=ok/);
  const stateBefore = fs.readFileSync(h.stateFile('backup_old'), 'utf8').trim();
  assert.match(stateBefore, /^\d+$/);

  // 2. Второй прогон с той же проблемой: подавлен cooldown.
  const second = h.runAlerts();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(h.sql(), sql, 'новых событий нет');
  assert.equal(h.curlCalls().length, 1, 'новых отправок нет');
  assert.match(second.stdout, /suppress code=backup_old/);
  assert.match(h.prom(), /uyut_alerts_suppressed_total 1/);
  assert.equal(fs.readFileSync(h.stateFile('backup_old'), 'utf8').trim(), stateBefore);

  // 3. Cooldown истёк (эпизод продолжается): повтор — новое событие.
  // dedupe_key строится по epoch прогона: ждём следующую секунду, как
  // между реальными cron-запусками (они в минутах друг от друга).
  const expired = Math.floor(Date.now() / 1000) - 25 * 3600;
  fs.writeFileSync(h.stateFile('backup_old'), `${expired}\n`);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const third = h.runAlerts();
  assert.equal(third.status, 0, third.stderr);
  const sqlAfter = h.sql();
  assert.ok(sqlAfter.length > sql.length, 'повтор после cooldown записан');
  const keys = [...sqlAfter.matchAll(/'alert\.raised:backup_old:(\d+)'/g)].map((m) => m[1]);
  assert.equal(new Set(keys).size, 2, 'dedupe_key нового эпизода отличается');
  assert.match(h.prom(), /uyut_alerts_delivered_total\{channel="max_outbox"\} 2/);
  assert.match(h.prom(), /uyut_alerts_suppressed_total 1/);
});

test('алерты: восстановление — ✅ напрямую в оба канала, состояние снято, повторный сбой алертит сразу', { skip: skipReason() }, (t) => {
  const oldEpoch = Math.floor(Date.now() / 1000) - 30 * 3600;
  const h = setup(t, { backup: backupProm({ lastSuccessEpoch: oldEpoch }) });
  assert.equal(h.runAlerts().status, 0);
  assert.ok(fs.existsSync(h.stateFile('backup_old')));

  // Проблема ушла: свежий бэкап.
  h.setBackup(backupProm({}));
  const recovered = h.runAlerts();
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(fs.existsSync(h.stateFile('backup_old')), false, 'состояние снято');
  const calls = h.curlCalls();
  const recoverCalls = calls.filter((c) => c.includes('Восстановлено'));
  assert.equal(recoverCalls.length, 2, 'MAX direct + Telegram');
  assert.ok(recoverCalls.every((c) => c.includes('✅ Восстановлено: backup_old')));
  assert.match(recovered.stdout, /recover code=backup_old channel=max_direct result=ok/);
  assert.match(h.prom(), /uyut_alerts_resolved_total\{channel="max"\} 1/);
  assert.match(h.prom(), /uyut_alerts_firing 0/);

  // Новый эпизод сразу после восстановления — без ожидания cooldown.
  h.setBackup(backupProm({ lastSuccessEpoch: oldEpoch }));
  const again = h.runAlerts();
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /fire code=backup_old/);
  assert.ok(fs.existsSync(h.stateFile('backup_old')));
});

test('алерты: недоступный источник не «восстанавливает» чужие firing-коды', { skip: skipReason() }, (t) => {
  const h = setup(t, { metrics: metricsText({ heartbeatAge: 600 }) });
  assert.equal(h.runAlerts().status, 0);
  assert.ok(fs.existsSync(h.stateFile('worker_stopped')));
  const stateBefore = fs.readFileSync(h.stateFile('worker_stopped'), 'utf8');

  // app лёг: scrape не удался, рендер тоже недоступен.
  const result = h.runAlerts({ FAKE_METRICS_EXIT: '1', FAKE_RENDER_EXIT: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /fire code=app_unavailable severity=critical/);
  assert.equal(
    fs.readFileSync(h.stateFile('worker_stopped'), 'utf8'),
    stateBefore,
    'состояние worker_stopped сохранено',
  );
  assert.equal(result.stdout.includes('recover code=worker_stopped'), false);
  // app_unavailable ушёл в каналы сокращённым текстом (рендер недоступен).
  const calls = h.curlCalls().filter((c) => c.includes('app_unavailable'));
  assert.ok(calls.length >= 1);
  assert.ok(calls.every((c) => c.includes('Текст сокращён')));
  assert.match(h.prom(), /uyut_alerts_scrape_ok 0/);
  assert.match(h.prom(), /uyut_alerts_firing 2/);
});

test('алерты: MAX 401/403 по кодам outbox — max_auth', { skip: skipReason() }, (t) => {
  for (const code of ['max_config', 'access', 'http_401', 'http_403']) {
    const h = setup(t, {
      metrics: metricsText({ maxErrorEvents: `uyut_outbox_error_events{code="${code}"} 2` }),
    });
    const result = h.runAlerts();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /fire code=max_auth severity=critical/, code);
    // Здоровая БД и свежий heartbeat — контракт outbox соблюдён.
    assert.match(h.sql(), /"code":"max_auth","severity":"critical"/, code);
    fs.rmSync(h.tmp, { recursive: true, force: true });
  }
});

test('алерты: lag, dead-letter, аудит и диск — warning-коды через outbox', { skip: skipReason() }, (t) => {
  const h = setup(t, {
    metrics: metricsText({
      lag: 1200,
      dead: 3,
      auditErrors: 'uyut_audit_write_errors_total{code="DB_UNAVAILABLE"} 1',
    }),
  });
  const result = h.runAlerts({ ALERT_DISK_MIN_PERCENT: '99' });
  assert.equal(result.status, 0, result.stderr);
  for (const code of ['outbox_lag', 'outbox_dead', 'audit_write_errors', 'disk_full']) {
    assert.match(result.stdout, new RegExp(`fire code=${code} severity=warning`), code);
    assert.match(h.sql(), new RegExp(`"code":"${code}","severity":"warning"`), code);
  }
  assert.match(h.prom(), /uyut_alerts_firing 4/);
});

test('алерты: df-сбой — диск не оценён, состояние disk_full сохраняется; затем восстановление', { skip: skipReason() }, (t) => {
  const h = setup(t);
  const fired = h.runAlerts({ ALERT_DISK_MIN_PERCENT: '99' });
  assert.equal(fired.status, 0, fired.stderr);
  assert.match(fired.stdout, /fire code=disk_full severity=warning/);
  const stateBefore = fs.readFileSync(h.stateFile('disk_full'), 'utf8');

  const dfFail = h.runAlerts({ FAKE_DF_FAIL: '1' });
  assert.equal(dfFail.status, 0, dfFail.stderr);
  assert.match(dfFail.stderr, /df не дал чисел/);
  assert.equal(
    fs.readFileSync(h.stateFile('disk_full'), 'utf8'),
    stateBefore,
    'состояние disk_full сохранено при недоступном df',
  );
  assert.equal(dfFail.stdout.includes('recover code=disk_full'), false);

  const recovered = h.runAlerts();
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.match(recovered.stdout, /recover code=disk_full/);
  assert.equal(fs.existsSync(h.stateFile('disk_full')), false);
});

test('алерты: бэкап упал / restore-test упал / файлов нет', { skip: skipReason() }, (t) => {
  const h = setup(t, {
    backup: backupProm({ success: 0 }),
    restore: restoreProm({ success: 0 }),
  });
  const result = h.runAlerts();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /fire code=backup_failed severity=critical/);
  assert.match(result.stdout, /fire code=restore_failed severity=critical/);
  assert.equal(result.stdout.includes('fire code=restore_old'), false, 'возраст не дублирует отказ');

  const h2 = setup(t, { backup: null, restore: null });
  const result2 = h2.runAlerts();
  assert.equal(result2.status, 0, result2.stderr);
  assert.match(result2.stdout, /fire code=backup_old/);
  assert.match(result2.stdout, /fire code=restore_old/);
  fs.rmSync(h2.tmp, { recursive: true, force: true });
});

test('алерты: restore-test старше недели — restore_old', { skip: skipReason() }, (t) => {
  const h = setup(t, {
    restore: restoreProm({ runEpoch: Math.floor(Date.now() / 1000) - 9 * 86400 }),
  });
  const result = h.runAlerts();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /fire code=restore_old severity=warning/);
});

test('алерты: retention упал / не запускался — retention_failed и retention_old', { skip: skipReason() }, (t) => {
  const failed = setup(t, {
    metrics: metricsText({ retentionSuccess: 0, retentionAge: 60 }),
  });
  const failedRun = failed.runAlerts();
  assert.equal(failedRun.status, 0, failedRun.stderr);
  assert.match(failedRun.stdout, /fire code=retention_failed severity=critical/);
  assert.equal(failedRun.stdout.includes('fire code=retention_old'), false, 'свежий запуск не старый');
  fs.rmSync(failed.tmp, { recursive: true, force: true });

  const stale = setup(t, {
    metrics: metricsText({ retentionSuccess: 1, retentionAge: 37 * 3600 }),
  });
  const staleRun = stale.runAlerts();
  assert.equal(staleRun.status, 0, staleRun.stderr);
  assert.match(staleRun.stdout, /fire code=retention_old severity=warning/);
  assert.equal(staleRun.stdout.includes('fire code=retention_failed'), false);
});

test('алерты: секреты не в argv, логах и метриках; токен метрик идёт через stdin', { skip: skipReason() }, (t) => {
  const h = setup(t, { metrics: metricsText({ dbOk: 0 }) });
  const result = h.runAlerts();
  assert.equal(result.status, 0, result.stderr);
  const argv = h.calls();
  assertNoSecrets(argv, 'argv docker/curl');
  assertNoSecrets(result.stdout + result.stderr, 'вывод скрипта');
  assertNoSecrets(h.prom(), 'alerts.prom');
  assertNoSecrets(fs.readFileSync(h.stateFile('db_unavailable'), 'utf8'), 'состояние');
  // Scrape выполняется настоящим node-кодом скрипта (fetch подменён):
  // токен дошёл до заголовка через stdin и НЕ попал в argv процесса.
  const fetchLog = h.fetchLog();
  assert.ok(fetchLog.includes(`Bearer ${FAKE_METRICS_TOKEN}`), 'токен в заголовке fetch');
  assert.ok(fetchLog.includes('/api/metrics?format=prometheus'), 'URL scrape');
  assertNoSecrets(h.argvLog(), 'argv node-процесса scrape');
  // Секреты передаются в stdin-конфиге curl, а не в аргументах.
  const calls = h.curlCalls();
  assert.ok(calls.some((c) => c.includes(`bot${FAKE_TG_TOKEN}/sendMessage`)), 'TG токен в config');
  assert.ok(calls.some((c) => c.includes(`Authorization: ${FAKE_MAX_TOKEN}`)), 'MAX токен в config');
  // Ответы каналов (временные файлы) удалены.
  assert.deepEqual(
    fs.readdirSync(h.stateDir).filter((name) => name.includes('response')),
    [],
  );
});

test('алерты: отказ обоих каналов — firing помечен, повтор на следующем прогоне без cooldown', { skip: skipReason() }, (t) => {
  const h = setup(t, { metrics: metricsText({ dbOk: 0 }) });
  const failed = h.runAlerts({ FAKE_MAX_STATUS: '500', FAKE_TELEGRAM_STATUS: '500' });
  assert.equal(failed.status, 0, failed.stderr);
  assert.match(failed.stderr, /fire code=db_unavailable severity=critical channel=max result=failed/);
  assert.match(failed.stderr, /channel=telegram result=failed/);
  assert.equal(fs.readFileSync(h.stateFile('db_unavailable'), 'utf8').trim(), '0');
  assert.match(h.prom(), /uyut_alerts_failed_total\{channel="max"\} 1/);
  assert.match(h.prom(), /uyut_alerts_failed_total\{channel="telegram"\} 1/);
  assert.match(h.prom(), /uyut_alerts_delivered_total\{channel="telegram"\} 0/);

  // Каналы ожили — повтор сразу, несмотря на cooldown.
  const retry = h.runAlerts();
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /fire code=db_unavailable .*result=ok/);
  assert.match(h.prom(), /uyut_alerts_delivered_total\{channel="max_direct"\} 1/);
});

test('алерты: частичный отказ канала — доставка засчитана, ошибка посчитана', { skip: skipReason() }, (t) => {
  const h = setup(t, { metrics: metricsText({ dbOk: 0 }) });
  const result = h.runAlerts({ FAKE_TELEGRAM_STATUS: '500' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(h.prom(), /uyut_alerts_delivered_total\{channel="max_direct"\} 1/);
  assert.match(h.prom(), /uyut_alerts_failed_total\{channel="telegram"\} 1/);
  const epoch = fs.readFileSync(h.stateFile('db_unavailable'), 'utf8').trim();
  assert.notEqual(epoch, '0', 'успешный канал фиксирует время отправки');
});

test('алерты: MAX 200 с success:false — отказ, не доставка', { skip: skipReason() }, (t) => {
  const h = setup(t, { metrics: metricsText({ dbOk: 0 }) });
  const result = h.runAlerts({ FAKE_MAX_BODY: '{"success":false,"code":"forbidden"}' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /channel=max result=failed/);
  assert.match(h.prom(), /uyut_alerts_failed_total\{channel="max"\} 1/);
});

test('алерты: enqueue не удался — прямой MAX как fallback', { skip: skipReason() }, (t) => {
  const oldEpoch = Math.floor(Date.now() / 1000) - 30 * 3600;
  const h = setup(t, { backup: backupProm({ lastSuccessEpoch: oldEpoch }) });
  const result = h.runAlerts({ FAKE_PSQL_EXIT: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /fire code=backup_old severity=critical channel=max_direct result=ok/);
  assert.ok(h.curlCalls().some((c) => c.includes('platform-api2.max.ru')));
});

test('алерты: прямые отправки используют CA-бандл (системный + Минцифры)', { skip: skipReason() }, (t) => {
  const h = setup(t, { metrics: metricsText({ dbOk: 0 }) });
  const result = h.runAlerts();
  assert.equal(result.status, 0, result.stderr);
  // MAX API использует CA Минцифры: хостовый curl без бандла даёт TLS-отказ
  // (status=000, найдено ручным smoke на VDS 2026-12-05).
  const bundle = path.join(h.stateDir, '.ca-bundle.pem');
  assert.ok(h.calls().includes(`--cacert ${bundle}`), 'curl вызван с --cacert бандла');
  assert.ok(fs.existsSync(bundle), 'бандл собран');
  assert.equal(fs.statSync(bundle).mode & 0o777, 0o600, 'бандл доступен только owner');
  const content = fs.readFileSync(bundle, 'utf8');
  const russianCa = path.join(ROOT, 'certs/russian_trusted.pem');
  if (fs.existsSync(russianCa)) {
    assert.ok(
      content.includes(fs.readFileSync(russianCa, 'utf8').trim()),
      'CA Минцифры включён в бандл',
    );
  }
  const systemCa = '/etc/ssl/certs/ca-certificates.crt';
  if (fs.existsSync(systemCa)) {
    assert.ok(
      content.includes(fs.readFileSync(systemCa, 'utf8').trim()),
      'системные CA включены в бандл (иначе TLS Telegram сломается)',
    );
  }
  assert.match(result.stdout, /channel=max_direct result=ok/);
});

test('алерты: конфигурация — fail-closed по токену, каналам и порогам', { skip: skipReason() }, (t) => {
  const h = setup(t);
  const cases = [
    [{ METRICS_TOKEN: '' }, /METRICS_TOKEN/],
    [{ METRICS_TOKEN: 'short' }, /METRICS_TOKEN/],
    [{ METRICS_TOKEN: 'has space in token 123456' }, /METRICS_TOKEN/],
    [{ MAX_BOT_TOKEN: '', MAX_CHAT_ID: '', TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '' }, /ни один канал/],
    [{ ALERT_COOLDOWN_SEC: 'abc' }, /ALERT_COOLDOWN_SEC/],
    [{ ALERT_HEARTBEAT_MAX_AGE_SEC: '0' }, /ALERT_HEARTBEAT_MAX_AGE_SEC/],
    [{ ALERT_DISK_MIN_PERCENT: '100' }, /ALERT_DISK_MIN_PERCENT/],
    [{ ALERT_BACKUP_MAX_AGE_HOURS: '-1' }, /ALERT_BACKUP_MAX_AGE_HOURS/],
    [{ MAX_CHAT_ID: '12x45' }, /MAX_CHAT_ID/],
    [{ TELEGRAM_CHAT_ID: '12x45' }, /TELEGRAM_CHAT_ID/],
  ];
  for (const [extraEnv, message] of cases) {
    const result = h.runAlerts(extraEnv);
    assert.equal(result.status, 1, JSON.stringify(extraEnv));
    assert.match(result.stderr, message);
    assert.equal(h.curlCalls().length, 0, 'отправок при ошибке конфигурации нет');
  }
  // Конфигурация не трогает метрики (счётчики не загружены).
  assert.equal(fs.existsSync(path.join(h.stateDir, 'alerts.prom')), false);
});

test('алерты: только Telegram или только MAX — предупреждение, но прогон работает', { skip: skipReason() }, (t) => {
  const h = setup(t, { metrics: metricsText({ dbOk: 0 }) });
  const tgOnly = h.runAlerts({ MAX_BOT_TOKEN: '', MAX_CHAT_ID: '' });
  assert.equal(tgOnly.status, 0, tgOnly.stderr);
  assert.match(tgOnly.stderr, /канал MAX не настроен/);
  assert.equal(h.curlCalls().length, 1);
  assert.ok(h.curlCalls()[0].includes('api.telegram.org'));

  const h2 = setup(t, { metrics: metricsText({ dbOk: 0 }) });
  const maxOnly = h2.runAlerts({ TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '' });
  assert.equal(maxOnly.status, 0, maxOnly.stderr);
  assert.match(maxOnly.stderr, /Telegram не настроен/);
  assert.equal(h2.curlCalls().length, 1);
  assert.ok(h2.curlCalls()[0].includes('platform-api2.max.ru'));
  fs.rmSync(h2.tmp, { recursive: true, force: true });
});

test('алерты: параллельный запуск пропущен (flock, код 75)', { skip: skipReason() }, (t) => {
  const h = setup(t);
  const lockPath = path.join(h.stateDir, '.alerts.lock');
  fs.writeFileSync(lockPath, '');
  const holder = spawn('bash', ['-c', `exec 9>"${lockPath}"; flock -n 9; sleep 5`], {
    stdio: 'ignore',
  });
  t.after(() => holder.kill());
  // Дождаться захвата lock holder'ом.
  const wait = spawnSync('bash', ['-c', `for i in $(seq 1 50); do flock -n "${lockPath}" true 2>/dev/null || exit 0; sleep 0.1; done; exit 1`]);
  assert.equal(wait.status, 0, 'holder захватил lock');
  const result = h.runAlerts();
  assert.equal(result.status, 75);
  assert.match(result.stderr, /уже выполняется/);
  assert.equal(fs.existsSync(path.join(h.stateDir, 'alerts.prom')), false, 'метрики не тронуты');
});

test('алерты: ALERT_SEND_TEST — тестовая отправка напрямую, без состояния и счётчиков', { skip: skipReason() }, (t) => {
  const h = setup(t);
  const result = h.runAlerts({ ALERT_SEND_TEST: 'db_unavailable' });
  assert.equal(result.status, 0, result.stderr);
  const calls = h.curlCalls();
  assert.equal(calls.length, 2, 'MAX direct + Telegram');
  assert.ok(calls.every((c) => c.includes('🧪 ТЕСТ')));
  assert.ok(calls.every((c) => c.includes('db_unavailable')));
  assert.equal(h.sql(), '', 'тест не пишет в outbox (worker читает .env прода)');
  assert.deepEqual(fs.readdirSync(h.stateDir).filter((n) => n.endsWith('.state')), []);
  assert.equal(fs.existsSync(path.join(h.stateDir, 'alerts.prom')), false);
  assert.match(result.stdout, /test code=db_unavailable channel=max_direct result=ok/);

  const bad = h.runAlerts({ ALERT_SEND_TEST: 'unknown_code' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /неизвестный код/);
});

test('алерты: пропавший/упавший источник не «восстанавливает» backup/restore-коды', { skip: skipReason() }, (t) => {
  const h = setup(t, {
    backup: backupProm({ success: 0 }),
    restore: restoreProm({ success: 0 }),
  });
  const first = h.runAlerts();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /fire code=backup_failed/);
  assert.match(first.stdout, /fire code=restore_failed/);
  const backupState = fs.readFileSync(h.stateFile('backup_failed'), 'utf8');
  const restoreState = fs.readFileSync(h.stateFile('restore_failed'), 'utf8');

  // Файлы пропали (диск/размонтировали): статус неизвестен — не восстановление.
  h.setBackup(null);
  h.setRestore(null);
  const second = h.runAlerts();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.includes('recover code=backup_failed'), false);
  assert.equal(second.stdout.includes('recover code=restore_failed'), false);
  assert.equal(fs.readFileSync(h.stateFile('backup_failed'), 'utf8'), backupState);
  assert.equal(fs.readFileSync(h.stateFile('restore_failed'), 'utf8'), restoreState);
  assert.match(second.stdout, /fire code=backup_old/);
  assert.match(second.stdout, /fire code=restore_old/);

  // restore_old firing, затем restore-test упал: возраст успеха неизвестен.
  const h2 = setup(t, {
    restore: restoreProm({ runEpoch: Math.floor(Date.now() / 1000) - 9 * 86400 }),
  });
  assert.equal(h2.runAlerts().status, 0);
  assert.ok(fs.existsSync(h2.stateFile('restore_old')));
  const oldState = fs.readFileSync(h2.stateFile('restore_old'), 'utf8');
  h2.setRestore(restoreProm({ success: 0 }));
  const third = h2.runAlerts();
  assert.equal(third.status, 0, third.stderr);
  assert.match(third.stdout, /fire code=restore_failed/);
  assert.equal(third.stdout.includes('recover code=restore_old'), false);
  assert.equal(fs.readFileSync(h2.stateFile('restore_old'), 'utf8'), oldState);
  fs.rmSync(h2.tmp, { recursive: true, force: true });
});

test('алерты: отказ отправки восстановления — состояние остаётся, повтор на следующем прогоне', { skip: skipReason() }, (t) => {
  const h = setup(t, { metrics: metricsText({ dbOk: 0 }) });
  assert.equal(h.runAlerts().status, 0);
  assert.ok(fs.existsSync(h.stateFile('db_unavailable')));

  // Проблема ушла, но каналы легли — «восстановлено» не доставлено.
  h.setMetrics(metricsText());
  const failed = h.runAlerts({ FAKE_MAX_STATUS: '500', FAKE_TELEGRAM_STATUS: '500' });
  assert.equal(failed.status, 0, failed.stderr);
  assert.match(failed.stderr, /recover code=db_unavailable channel=max_direct result=failed/);
  assert.match(failed.stderr, /отложено/);
  assert.ok(fs.existsSync(h.stateFile('db_unavailable')), 'состояние сохранено для повтора');

  const retry = h.runAlerts();
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /recover code=db_unavailable channel=max_direct result=ok/);
  assert.equal(fs.existsSync(h.stateFile('db_unavailable')), false);
});

test('алерты: границы порогов (heartbeat, lag, возраст бэкапа/restore)', { skip: skipReason() }, (t) => {
  const now = Math.floor(Date.now() / 1000);
  const cases = [
    ['worker_stopped', { metrics: metricsText({ heartbeatAge: 300 }) }, false],
    ['worker_stopped', { metrics: metricsText({ heartbeatAge: 301 }) }, true],
    ['outbox_lag', { metrics: metricsText({ lag: 900 }) }, false],
    ['outbox_lag', { metrics: metricsText({ lag: 901 }) }, true],
    // ±60 с от границы: NOW_EPOCH прогона чуть позже времени теста.
    ['backup_old', { backup: backupProm({ lastSuccessEpoch: now - 25 * 3600 + 60 }) }, false],
    ['backup_old', { backup: backupProm({ lastSuccessEpoch: now - 25 * 3600 - 60 }) }, true],
    ['restore_old', { restore: restoreProm({ runEpoch: now - 8 * 86400 + 60 }) }, false],
    ['restore_old', { restore: restoreProm({ runEpoch: now - 8 * 86400 - 60 }) }, true],
  ];
  for (const [code, fixtures, shouldFire] of cases) {
    const h = setup(t, fixtures);
    const result = h.runAlerts();
    assert.equal(result.status, 0, result.stderr);
    const fired = result.stdout.includes(`fire code=${code}`);
    assert.equal(fired, shouldFire, `${code}: fixtures=${JSON.stringify(fixtures).slice(0, 80)}`);
    fs.rmSync(h.tmp, { recursive: true, force: true });
  }
});

test('алерты: часы ушли назад — повтор подавлен, не спам', { skip: skipReason() }, (t) => {
  const h = setup(t, { metrics: metricsText({ dbOk: 0 }) });
  assert.equal(h.runAlerts().status, 0);
  const future = Math.floor(Date.now() / 1000) + 3600;
  fs.writeFileSync(h.stateFile('db_unavailable'), `${future}\n`);
  const result = h.runAlerts();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /suppress code=db_unavailable/);
  assert.equal(h.curlCalls().length, 2, 'новых отправок нет');
});

test('алерты: астрономический порог — ошибка конфигурации без переполнения', { skip: skipReason() }, (t) => {
  const h = setup(t);
  const result = h.runAlerts({ ALERT_COOLDOWN_SEC: '99999999999999999999' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ALERT_COOLDOWN_SEC/);
});

test('алерты: ALERT_SEND_TEST из .env игнорируется (только env)', { skip: skipReason() }, (t) => {
  const h = setup(t);
  const envFile = path.join(h.tmp, 'send-test.env');
  fs.writeFileSync(envFile, 'ALERT_SEND_TEST=backup_old\n');
  const result = h.runAlerts({ ALERT_ENV_FILE: envFile });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.includes('test code='), false, 'тестовая отправка не запустилась');
  assert.match(result.stdout, /run ok/);
});

test('алерты: SQL enqueue совместим со схемой outbox на реальном PostgreSQL', { skip: process.env.CI ? false : skipReason() }, async (t) => {
  const dockerVersion = run('docker', ['compose', 'version']);
  if (dockerVersion.status !== 0) {
    t.skip('docker compose недоступен');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uyut-alerts-db-'));
  const composeFile = path.join(tmp, 'compose.yml');
  const project = `uyut-alerts-db-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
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
  const compose = (args, options = {}) =>
    run('docker', ['compose', '-f', composeFile, '-p', project, ...args], { timeout: 180_000, ...options });

  t.after(() => {
    compose(['down', '-v', '--remove-orphans'], { stdio: 'ignore' });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const up = compose(['up', '-d', '--wait', 'db']);
  assert.equal(up.status, 0, `docker compose up: ${up.stderr}`);
  const port = compose(['port', 'db', '5432']);
  assert.equal(port.status, 0, port.stderr);
  const hostPort = port.stdout.trim().split(':').pop();
  const databaseUrl = `postgres://uyut:test-password@127.0.0.1:${hostPort}/uyut`;

  // Миграции — host-Node, как db:migrate (порт опубликован на loopback).
  const migrate = run('node', [path.join(ROOT, 'packages/core/src/db/cli.js'), 'migrate'], {
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      POSTGRES_APP_PASSWORD: 'test-app-password-123',
    },
    timeout: 120_000,
  });
  assert.equal(migrate.status, 0, `migrate: ${migrate.stderr}`);

  // SQL, который сгенерировал alerts.sh (стаб записал его в sql.log).
  const h = setup(t, { backup: backupProm({ lastSuccessEpoch: Math.floor(Date.now() / 1000) - 30 * 3600 }) });
  const scripted = h.runAlerts();
  assert.equal(scripted.status, 0, scripted.stderr);
  const sql = h.sql().trim();
  assert.match(sql, /^INSERT INTO outbox_events/);

  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(sql);
    // Повтор того же dedupe_key — не второе событие (контракт producer).
    await client.query(sql);
    const { rows } = await client.query(
      `SELECT type, version, payload, status, attempts, dedupe_key
         FROM outbox_events WHERE type = 'alert.raised'`,
    );
    assert.equal(rows.length, 1, 'ON CONFLICT не создал дубль');
    assert.equal(rows[0].version, 1);
    assert.equal(rows[0].status, 'pending');
    assert.equal(rows[0].attempts, 0);
    assert.deepEqual(rows[0].payload, { code: 'backup_old', severity: 'critical' });
    assert.match(rows[0].dedupe_key, /^alert\.raised:backup_old:\d+$/);
  } finally {
    await client.end();
  }
});
