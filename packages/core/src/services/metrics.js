// Метрики R1 (US-23/T-04): числа для алертов T-05 и разбора инцидентов.
//
// Источники: очереди outbox и заявок, heartbeat в БД (переживают рестарт),
// last_error событий failed/dead (ошибки доставки по кодам), кумулятивные
// счётчики ошибок записи/worker'а в памяти процесса, память/uptime самого
// процесса, диск (fs.statfs) и статус бэкапа из файлов backup.sh.
//
// ПДн нет: только технические коды из allowlist, статусы и счётчики.
// Дашборд не входит; формат — JSON DTO и Prometheus-текст (uyut_*).
import { readFile, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { query } from '../db/pool.js';
import { getAuditWriteErrors } from '../db/audit.js';
import { getOutboxWriteErrors } from '../db/outbox.js';
import { getRequestWriteErrors } from '../db/requests.js';
import { getRequestQueueStats } from './request-search.js';
import { getRetentionState } from '../db/retention.js';
import { isKnownOutboxErrorCode } from '../domain/outbox-errors.js';
import { getAuditStats } from './audit.js';
import { DEFAULT_WORKER_ID, getWorkerHeartbeat } from './heartbeat.js';
import { getOutboxQueueStats } from './outbox.js';
import { getOutboxWorkerErrors } from './outbox-worker.js';

const ERROR_EVENTS_SQL = `
  SELECT last_error AS code, count(*)::int AS events
    FROM outbox_events
   WHERE status IN ('failed', 'dead')
     AND last_error IS NOT NULL
   GROUP BY last_error
   ORDER BY last_error
`;

function requireDate(value, field) {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError(`${field} должен быть Date.`);
  }
  return value;
}

function requireOptionalPath(value, field) {
  if (value !== null && value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
    throw new TypeError(`${field} должен быть непустой строкой или null.`);
  }
  return value ? value : null;
}

// Код в метрику — только из allowlist; испорченная строка в БД не должна
// превратиться в произвольную метку (и потенциальный текст клиента).
function safeErrorCode(code) {
  return typeof code === 'string' && isKnownOutboxErrorCode(code) ? code : 'unknown';
}

// Коды процессных счётчиков (ошибки записи outbox/аудита) приходят из
// normalizeDatabaseError: DB_UNAVAILABLE, PG_XXXXX, имена классов. Это не
// outbox-allowlist, но формат технического кода обязателен: свободный текст
// в метку не попадает.
const PROCESS_CODE_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
function safeProcessCode(code) {
  return typeof code === 'string' && PROCESS_CODE_RE.test(code) ? code : 'unknown';
}

// Нормализация при сборе: и JSON, и Prometheus получают одинаковые
// технические коды; произвольный code/name из будущего источника не попадёт
// в ответ ни в каком формате.
function normalizeProcessErrors(entries) {
  const byCode = new Map();
  for (const { code, errors } of entries) {
    const safe = safeProcessCode(code);
    byCode.set(safe, (byCode.get(safe) ?? 0) + errors);
  }
  return [...byCode]
    .map(([code, errors]) => ({ code, errors }))
    .sort((left, right) => left.code.localeCompare(right.code));
}

// Retention-отчёт пишется джобой; в метрики попадают только известные типы,
// действия и числа. Неизвестная строка не становится произвольной меткой.
const RETENTION_TYPES = new Set([
  'requests',
  'bookings',
  'audit_events',
  'idempotency_keys',
  'logs',
  'backups',
  'consent_versions',
]);
const RETENTION_ACTIONS = new Set(['delete', 'anonymize', 'keep']);

async function collectRetention(pool, now) {
  try {
    const state = await getRetentionState(pool);
    if (!state) return null;
    const finishedAt = state.finishedAt ? new Date(state.finishedAt) : null;
    const ageSec =
      finishedAt && Number.isFinite(finishedAt.getTime())
        ? Math.max(0, Math.floor((now.getTime() - finishedAt.getTime()) / 1000))
        : null;
    const rawTypes = Array.isArray(state.report?.types) ? state.report.types : [];
    const types = rawTypes.map((item) => ({
      dataType: RETENTION_TYPES.has(item?.dataType) ? item.dataType : 'unknown',
      action: RETENTION_ACTIONS.has(item?.action) ? item.action : 'unknown',
      affected: Number.isFinite(Number(item?.affected)) ? Number(item.affected) : 0,
    }));
    return {
      status: state.status === 'ok' ? 'ok' : 'failed',
      ageSec,
      errorCode: state.errorCode ? safeProcessCode(state.errorCode) : null,
      affected: types.reduce((sum, item) => sum + item.affected, 0),
      types,
    };
  } catch {
    // Нет таблицы/состояния — метрика недоступна, а не ошибка всего endpoint.
    return null;
  }
}

function aggregateErrorEvents(rows) {
  const byCode = new Map();
  for (const row of rows) {
    const code = safeErrorCode(row.code);
    byCode.set(code, (byCode.get(code) ?? 0) + row.events);
  }
  return [...byCode]
    .map(([code, events]) => ({ code, events }))
    .sort((left, right) => left.code.localeCompare(right.code));
}

// Диск: ёмкость ФС, на которой лежит указанный путь. В контейнере overlay
// отражает диск хоста. Ошибка чтения — не сбой сбора: секция null.
async function collectDisk(diskPath, statfsImpl) {
  if (!diskPath) return null;
  try {
    const stats = await statfsImpl(diskPath);
    const blockSize = Number(stats.bsize);
    if (!Number.isFinite(blockSize) || blockSize <= 0) return null;
    return {
      totalBytes: Number(stats.blocks) * blockSize,
      freeBytes: Number(stats.bfree) * blockSize,
      availableBytes: Number(stats.bavail) * blockSize,
    };
  } catch {
    return null;
  }
}

function epochSeconds(value) {
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

// Статус бэкапа из файлов backup.sh (US-23/T-01): last-status.json и
// last-success.epoch. Каталог не задан или файлов нет — секция null;
// на VDS возраст бэкапа для алертов читается и из backup.prom на хосте.
async function collectBackup(backupDir, now, readFileImpl) {
  if (!backupDir) return null;
  let status;
  try {
    status = JSON.parse(await readFileImpl(join(backupDir, 'last-status.json'), 'utf8'));
  } catch {
    return null;
  }
  if (!status || typeof status !== 'object' || Array.isArray(status)) return null;

  let lastSuccess = 0;
  try {
    const raw = (await readFileImpl(join(backupDir, 'last-success.epoch'), 'utf8')).trim();
    if (/^\d+$/.test(raw)) lastSuccess = Number(raw);
  } catch {
    // Файла ещё нет: успешных бэкапов не было.
  }

  const finishedAt = epochSeconds(status.finished_at);
  return {
    lastRunSuccess: status.status === 'ok' ? 1 : 0,
    lastExitCode: Number.isInteger(status.exit_code) ? status.exit_code : null,
    lastRunTimestampSeconds: finishedAt,
    lastDurationSeconds: Number.isFinite(status.duration_seconds) ? status.duration_seconds : null,
    lastSizeBytes: Number.isFinite(status.size_bytes) ? status.size_bytes : null,
    lastSuccessTimestampSeconds: lastSuccess,
    lastSuccessAgeSeconds:
      lastSuccess > 0 ? Math.max(0, Math.floor(now.getTime() / 1000) - lastSuccess) : null,
  };
}

export async function collectMetrics(
  pool,
  {
    now = new Date(),
    workerId = DEFAULT_WORKER_ID,
    diskPath = null,
    backupDir = null,
    appStats = null,
    statfsImpl = statfs,
    readFileImpl = readFile,
  } = {},
) {
  requireDate(now, 'collectMetrics: now');
  if (typeof workerId !== 'string' || workerId.trim() === '' || workerId.length > 64) {
    throw new TypeError('collectMetrics: workerId — непустая строка до 64 символов.');
  }
  diskPath = requireOptionalPath(diskPath, 'collectMetrics: diskPath');
  backupDir = requireOptionalPath(backupDir, 'collectMetrics: backupDir');
  if (typeof statfsImpl !== 'function' || typeof readFileImpl !== 'function') {
    throw new TypeError('collectMetrics: statfsImpl и readFileImpl должны быть функциями.');
  }

  const memory = process.memoryUsage();
  const snapshot = {
    dbOk: false,
    outbox: null,
    outboxErrorEvents: [],
    workerHeartbeatAgeSec: null,
    auditEventsTotal: null,
    writeErrors: normalizeProcessErrors(getOutboxWriteErrors()),
    auditWriteErrors: normalizeProcessErrors(getAuditWriteErrors()),
    requests: null,
    requestWriteErrors: normalizeProcessErrors(getRequestWriteErrors()),
    workerErrors: normalizeProcessErrors(getOutboxWorkerErrors()),
    process: {
      uptimeSec: Math.floor(process.uptime()),
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
    },
    disk: await collectDisk(diskPath, statfsImpl),
    backup: await collectBackup(backupDir, now, readFileImpl),
    retention: await collectRetention(pool, now),
    app: typeof appStats === 'function' ? appStats() : appStats,
  };

  // БД недоступна — метрики процесса и диска всё равно отдаются: алерт
  // «БД лежит» строится по dbOk, а не по отказу всего endpoint.
  if (!pool || typeof pool.query !== 'function') return snapshot;
  try {
    await query(pool, 'SELECT 1');
  } catch {
    return snapshot;
  }
  snapshot.dbOk = true;

  try {
    snapshot.outbox = await getOutboxQueueStats(pool, { now });
  } catch {
    snapshot.dbOk = false;
    return snapshot;
  }
  try {
    const { rows } = await query(pool, ERROR_EVENTS_SQL);
    snapshot.outboxErrorEvents = aggregateErrorEvents(rows);
  } catch {
    // Очередь прочитана, агрегат ошибок — нет: не роняем весь сбор.
    snapshot.outboxErrorEvents = [];
  }
  try {
    const heartbeat = await getWorkerHeartbeat(pool, { workerId });
    snapshot.workerHeartbeatAgeSec = heartbeat
      ? Math.max(0, Math.floor((now.getTime() - heartbeat.lastSeenAt.getTime()) / 1000))
      : null;
  } catch {
    snapshot.workerHeartbeatAgeSec = null;
  }
  try {
    // TD-015: рост/остановка записи аудита видны по счётчику событий.
    snapshot.auditEventsTotal = (await getAuditStats(pool)).total;
  } catch {
    snapshot.auditEventsTotal = null;
  }
  try {
    // Очередь заявок (US-02/T-06): статусы, дубли, возраст неразобранного.
    snapshot.requests = await getRequestQueueStats(pool, { now });
  } catch {
    snapshot.requests = null;
  }
  return snapshot;
}

function escapeLabel(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

// Prometheus text exposition (version 0.0.4). Имена стабильны: на них
// опираются алерты US-23/T-05. Метки — только технические коды и статусы.
// HELP/TYPE — ровно один раз на имя, затем все сэмплы семейства: этого
// требует спецификация формата.
export function renderPrometheus(snapshot) {
  const families = new Map();
  const add = (name, type, help, value, labels = '') => {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return;
    let family = families.get(name);
    if (!family) {
      family = { type, help, samples: [] };
      families.set(name, family);
    }
    family.samples.push(`${name}${labels} ${Number(value)}`);
  };
  const gauge = (name, help, value, labels = '') => add(name, 'gauge', help, value, labels);
  const counter = (name, help, value, labels = '') => add(name, 'counter', help, value, labels);
  const codeLabel = (code) => `{code="${escapeLabel(safeErrorCode(code))}"}`;
  const processCodeLabel = (code) => `{code="${escapeLabel(safeProcessCode(code))}"}`;

  gauge('uyut_metrics_db_ok', '1 — БД доступна и метрики очереди собраны, 0 — нет.', snapshot.dbOk ? 1 : 0);

  const outbox = snapshot.outbox;
  if (outbox) {
    gauge('uyut_outbox_pending', 'События outbox в статусе pending.', outbox.pending);
    gauge('uyut_outbox_failed', 'События outbox в статусе failed (ждут ретрая).', outbox.failed);
    gauge('uyut_outbox_sent', 'События outbox в статусе sent.', outbox.sent);
    gauge('uyut_outbox_dead', 'События outbox в dead-letter.', outbox.dead);
    gauge('uyut_outbox_due', 'События, готовые к попытке сейчас.', outbox.due);
    gauge('uyut_outbox_exhausted', 'События с исчерпанными попытками.', outbox.exhausted);
    gauge('uyut_outbox_total', 'Всего событий outbox.', outbox.total);
    gauge(
      'uyut_outbox_oldest_pending_age_seconds',
      'Возраст старейшего неотправленного события, секунды.',
      outbox.oldestPendingAgeSec,
    );
    gauge('uyut_outbox_max_attempts', 'Максимум попыток среди неотправленных событий.', outbox.maxAttempts);
  }
  for (const { code, events } of snapshot.outboxErrorEvents ?? []) {
    gauge(
      'uyut_outbox_error_events',
      'События failed/dead по коду последней ошибки (из БД, переживает рестарт).',
      events,
      codeLabel(code),
    );
  }
  for (const { code, errors } of snapshot.writeErrors ?? []) {
    counter(
      'uyut_outbox_write_errors_total',
      'Ошибки записи в outbox в этом процессе по техническому коду.',
      errors,
      processCodeLabel(code),
    );
  }
  for (const { code, errors } of snapshot.auditWriteErrors ?? []) {
    counter(
      'uyut_audit_write_errors_total',
      'Ошибки записи аудита в этом процессе по техническому коду.',
      errors,
      processCodeLabel(code),
    );
  }
  gauge('uyut_audit_events', 'Всего событий аудита в БД (переживает рестарт).', snapshot.auditEventsTotal);

  const requests = snapshot.requests;
  if (requests) {
    for (const { status, count } of requests.statusCounts) {
      gauge(
        'uyut_requests_by_status',
        'Заявки по статусу (из БД, переживает рестарт).',
        count,
        `{status="${escapeLabel(status)}"}`,
      );
    }
    gauge('uyut_requests_total', 'Всего заявок.', requests.total);
    gauge('uyut_requests_duplicates', 'Заявки с пометкой «возможный дубль».', requests.duplicates);
    gauge('uyut_requests_untriaged', 'Неразобранные заявки: new/conflict/pending.', requests.untriaged);
    gauge(
      'uyut_requests_oldest_untriaged_age_seconds',
      'Возраст старейшей неразобранной заявки, секунды.',
      requests.oldestUntriagedAgeSec,
    );
  }
  for (const { code, errors } of snapshot.requestWriteErrors ?? []) {
    counter(
      'uyut_request_write_errors_total',
      'Ошибки записи заявок в этом процессе по техническому коду.',
      errors,
      processCodeLabel(code),
    );
  }

  const retention = snapshot.retention;
  if (retention) {
    gauge(
      'uyut_retention_last_run_success',
      '1 — последняя retention-джоба завершилась ok, 0 — failed.',
      retention.status === 'ok' ? 1 : 0,
    );
    gauge(
      'uyut_retention_last_run_age_seconds',
      'Возраст последнего завершённого запуска retention, секунды.',
      retention.ageSec,
    );
    gauge(
      'uyut_retention_last_affected_total',
      'Строк изменено/удалено последним запуском retention.',
      retention.affected,
    );
    for (const item of retention.types) {
      gauge(
        'uyut_retention_type_affected_total',
        'Строк изменено/удалено последним запуском по типу данных.',
        item.affected,
        `{data_type="${escapeLabel(item.dataType)}",action="${escapeLabel(item.action)}"}`,
      );
    }
  }
  for (const { code, errors } of snapshot.workerErrors ?? []) {
    counter(
      'uyut_outbox_worker_errors_total',
      'Ошибки worker в этом процессе по техническому коду.',
      errors,
      processCodeLabel(code),
    );
  }
  gauge(
    'uyut_worker_heartbeat_age_seconds',
    'Возраст heartbeat worker в БД, секунды; нет метрики — heartbeat не писали.',
    snapshot.workerHeartbeatAgeSec,
  );

  const proc = snapshot.process;
  if (proc) {
    gauge('uyut_process_uptime_seconds', 'Uptime процесса API, секунды.', proc.uptimeSec);
    gauge('uyut_process_resident_memory_bytes', 'RSS процесса, байты.', proc.rssBytes);
    gauge('uyut_process_heap_used_bytes', 'Используемая куча V8, байты.', proc.heapUsedBytes);
  }

  const disk = snapshot.disk;
  if (disk) {
    gauge('uyut_disk_total_bytes', 'Ёмкость ФС по метрике диска, байты.', disk.totalBytes);
    gauge('uyut_disk_free_bytes', 'Свободно на ФС, байты.', disk.freeBytes);
    gauge('uyut_disk_available_bytes', 'Доступно непривилегированному процессу, байты.', disk.availableBytes);
  }

  const backup = snapshot.backup;
  if (backup) {
    gauge('uyut_backup_last_run_success', '1 — последний запуск бэкапа успешен, 0 — ошибка.', backup.lastRunSuccess);
    gauge('uyut_backup_last_exit_code', 'Код возврата последнего запуска бэкапа.', backup.lastExitCode);
    gauge('uyut_backup_last_run_timestamp_seconds', 'Время последнего запуска бэкапа (epoch).', backup.lastRunTimestampSeconds);
    gauge('uyut_backup_last_duration_seconds', 'Длительность последнего запуска бэкапа.', backup.lastDurationSeconds);
    gauge('uyut_backup_last_size_bytes', 'Размер последнего зашифрованного дампа.', backup.lastSizeBytes);
    gauge('uyut_backup_last_success_timestamp_seconds', 'Время последнего успешного бэкапа (0 — ещё не было).', backup.lastSuccessTimestampSeconds);
    gauge('uyut_backup_last_success_age_seconds', 'Возраст успешного бэкапа, секунды.', backup.lastSuccessAgeSeconds);
  }

  const app = snapshot.app;
  if (app) {
    counter('uyut_http_health_requests_total', 'Запросов /api/health с момента старта.', app.healthRequests);
    counter('uyut_http_ready_requests_total', 'Запросов /api/ready с момента старта.', app.readyRequests);
    gauge('uyut_http_ready_last_duration_milliseconds', 'Длительность последней проверки /api/ready, мс.', app.lastReadyDurationMs);
    counter('uyut_http_5xx_total', 'Ответов API с кодом >= 500 с момента старта.', app.http5xx);
    gauge('uyut_http_active_requests', 'Активные запросы /api/feedback.', app.activeRequests);
    gauge('uyut_app_draining', '1 — процесс в drain, новые заявки отклоняются.', app.draining ? 1 : 0);
    gauge('uyut_max_queue_depth', 'Очередь клиента MAX в этом процессе.', app.maxQueueDepth);
  }

  const lines = [];
  for (const [name, family] of families) {
    lines.push(`# HELP ${name} ${family.help}`);
    lines.push(`# TYPE ${name} ${family.type}`);
    lines.push(...family.samples);
  }
  return `${lines.join('\n')}\n`;
}
