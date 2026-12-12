// Retention-джоба (US-24/T-02): применяет утверждённую политику хранения.
//
// Dry-run — режим по умолчанию: сначала оператор видит, сколько строк
// попадёт под срок, и только потом запускает --apply. Джоба берёт
// session-level advisory lock, поэтому второй запуск не начнёт работу
// параллельно; записи коммитятся пачками, повтор идемпотентен.
//
// ПДн в отчёт не попадают: только типы данных, счётчики, cutoff и
// технические коды. Заявки обезличиваются, а не удаляются: история статусов
// и аудит остаются, версия согласия не меняется (триггер US-24/T-01).
import { appendAudit } from '../db/audit.js';
import { withTransaction } from '../db/pool.js';
import {
  anonymizeBookingBatch,
  anonymizeRequestBatch,
  countActiveBookings,
  countActiveRequests,
  countAuditBefore,
  countEligibleBookings,
  countEligibleRequests,
  countExpiredIdempotencyKeys,
  deleteAuditBatch,
  deleteExpiredIdempotencyKeysBatch,
  loadCurrentRetentionCutoff,
  loadRetentionCutoff,
  loadRetentionPolicy,
  recordRetentionState,
  selectEligibleBookingBatch,
  selectEligibleRequestBatch,
  setAuditRetentionCutoff,
} from '../db/retention.js';

// Не пересекается с MIGRATION_LOCK_KEY (727001).
export const RETENTION_LOCK_KEY = 727_002;
export const DEFAULT_RETENTION_BATCH_SIZE = 100;
export const MAX_RETENTION_BATCH_SIZE = 1000;
export const ANONYMIZED_CLIENT_NAME = 'Анонимизировано';
export const ANONYMIZED_CONTACT_VALUE = '—';

const ERROR_CODE_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

function requireDate(value, field) {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError(`${field} должен быть Date.`);
  }
  return value;
}

function requireBatchSize(value) {
  if (
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_RETENTION_BATCH_SIZE
  ) {
    throw new TypeError(
      `runRetention: batchSize должен быть целым числом от 1 до ${MAX_RETENTION_BATCH_SIZE}.`,
    );
  }
  return value;
}

function safeErrorCode(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (ERROR_CODE_RE.test(code)) return code;
  const name = typeof error?.name === 'string' ? error.name : '';
  return ERROR_CODE_RE.test(name) ? name : 'unknown';
}

function iso(value) {
  return value instanceof Date ? value.toISOString() : null;
}

function baseReport(policy, cutoff) {
  return {
    dataType: policy.dataType,
    action: policy.action,
    handler: policy.handler,
    retention: policy.retention,
    cutoff: iso(cutoff),
  };
}

async function processRequests(pool, policy, { now, dryRun, batchSize }) {
  const cutoff = await loadRetentionCutoff(pool, 'requests', now);
  if (!cutoff) throw new Error('retention: для requests не задан срок');
  const report = baseReport(policy, cutoff);
  const skippedActive = await countActiveRequests(pool, cutoff);

  if (dryRun) {
    return {
      ...report,
      matched: await countEligibleRequests(pool, cutoff),
      affected: 0,
      skippedActive,
      batches: 0,
    };
  }

  let matched = 0;
  let affected = 0;
  let batches = 0;
  for (;;) {
    const result = await withTransaction(pool, async (client) => {
      const rows = await selectEligibleRequestBatch(client, { cutoff, limit: batchSize });
      if (rows.length === 0) return { scanned: 0, anonymized: 0 };
      const updated = await anonymizeRequestBatch(client, {
        ids: rows.map((row) => row.id),
        clientName: ANONYMIZED_CLIENT_NAME,
        contactValue: ANONYMIZED_CONTACT_VALUE,
      });
      for (const row of updated) {
        await appendAudit(client, {
          source: 'system',
          actor: 'system',
          action: 'request.anonymize',
          entityType: 'request',
          entityId: row.id,
          before: { id: row.id },
          after: {
            id: row.id,
            number: row.number,
            status: row.status,
            version: row.version,
          },
        });
      }
      return { scanned: rows.length, anonymized: updated.length };
    });

    if (result.scanned === 0) break;
    matched += result.scanned;
    affected += result.anonymized;
    batches += 1;
    if (result.scanned < batchSize) break;
  }

  return { ...report, matched, affected, skippedActive, batches };
}

// Бронь обезличивается, а не удаляется: история и аудит остаются.
// Единственные ПДн брони — адрес выезда; имя и контакт живут в заявке.
async function processBookings(pool, policy, { now, dryRun, batchSize }) {
  const cutoff = await loadRetentionCutoff(pool, 'bookings', now);
  if (!cutoff) throw new Error('retention: для bookings не задан срок');
  const report = baseReport(policy, cutoff);
  const skippedActive = await countActiveBookings(pool, cutoff);

  if (dryRun) {
    return {
      ...report,
      matched: await countEligibleBookings(pool, cutoff),
      affected: 0,
      skippedActive,
      batches: 0,
    };
  }

  let matched = 0;
  let affected = 0;
  let batches = 0;
  for (;;) {
    const result = await withTransaction(pool, async (client) => {
      const rows = await selectEligibleBookingBatch(client, { cutoff, limit: batchSize });
      if (rows.length === 0) return { scanned: 0, anonymized: 0 };
      const updated = await anonymizeBookingBatch(client, {
        ids: rows.map((row) => row.id),
      });
      for (const row of updated) {
        await appendAudit(client, {
          source: 'system',
          actor: 'system',
          action: 'booking.anonymize',
          entityType: 'booking',
          entityId: row.id,
          before: { id: row.id },
          after: {
            id: row.id,
            status: row.status,
            version: row.version,
          },
        });
      }
      return { scanned: rows.length, anonymized: updated.length };
    });

    if (result.scanned === 0) break;
    matched += result.scanned;
    affected += result.anonymized;
    batches += 1;
    if (result.scanned < batchSize) break;
  }

  return { ...report, matched, affected, skippedActive, batches };
}

async function processAudit(pool, policy, { dryRun, batchSize }) {
  // Cutoff аудита — по часам БД, чтобы не зависеть от часов процесса.
  const cutoff = await loadCurrentRetentionCutoff(pool, 'audit_events');
  if (!cutoff) throw new Error('retention: для audit_events не задан срок');
  const report = baseReport(policy, cutoff);

  if (dryRun) {
    return {
      ...report,
      matched: await countAuditBefore(pool, cutoff),
      affected: 0,
      batches: 0,
    };
  }

  let matched = 0;
  let affected = 0;
  let batches = 0;
  for (;;) {
    const deleted = await withTransaction(pool, async (client) => {
      await setAuditRetentionCutoff(client, cutoff);
      return deleteAuditBatch(client, { cutoff, limit: batchSize });
    });
    if (deleted === 0) break;
    matched += deleted;
    affected += deleted;
    batches += 1;
    if (deleted < batchSize) break;
  }

  return { ...report, matched, affected, batches };
}

async function processIdempotencyKeys(pool, policy, { now, dryRun, batchSize }) {
  // Ключ живёт до expires_at, а не до created_at + срок политики.
  const report = baseReport(policy, now);

  if (dryRun) {
    return {
      ...report,
      matched: await countExpiredIdempotencyKeys(pool, now),
      affected: 0,
      batches: 0,
    };
  }

  let matched = 0;
  let affected = 0;
  let batches = 0;
  for (;;) {
    const deleted = await withTransaction(pool, (client) =>
      deleteExpiredIdempotencyKeysBatch(client, { now, limit: batchSize }),
    );
    if (deleted === 0) break;
    matched += deleted;
    affected += deleted;
    batches += 1;
    if (deleted < batchSize) break;
  }

  return { ...report, matched, affected, batches };
}

// Действие, которое джоба реально умеет для типа. Политика не должна
// молча превращать delete в anonymize или наоборот: это потеря данных.
const SUPPORTED_ACTIONS = Object.freeze({
  requests: 'anonymize',
  bookings: 'anonymize',
  audit_events: 'delete',
  idempotency_keys: 'delete',
});

async function processPolicy(pool, policy, options) {
  if (policy.handler === 'external') {
    if (policy.action !== 'delete') {
      throw new Error(`retention: внешний тип ${policy.dataType} поддерживает только delete`);
    }
    return {
      ...baseReport(policy, null),
      matched: null,
      affected: null,
      mechanism: policy.mechanism,
    };
  }
  if (policy.action === 'keep') {
    return { ...baseReport(policy, null), matched: 0, affected: 0, batches: 0 };
  }

  const expected = SUPPORTED_ACTIONS[policy.dataType];
  if (!expected) {
    throw new Error(`retention: нет обработчика для типа ${policy.dataType}`);
  }
  if (policy.action !== expected) {
    throw new Error(
      `retention: ${policy.dataType} поддерживает только ${expected}, а политика задаёт ${policy.action}`,
    );
  }
  if (policy.dataType === 'requests') return processRequests(pool, policy, options);
  if (policy.dataType === 'bookings') return processBookings(pool, policy, options);
  if (policy.dataType === 'audit_events') return processAudit(pool, policy, options);
  if (policy.dataType === 'idempotency_keys') {
    return processIdempotencyKeys(pool, policy, options);
  }

  // SUPPORTED_ACTIONS выше уже отсекает неизвестные типы; явный отказ не даёт
  // новому типу молча уйти в обработчик ключей идемпотентности.
  throw new Error(`retention: нет обработчика для типа ${policy.dataType}`);
}

function summarize(types) {
  const totals = { matched: 0, affected: 0, anonymized: 0, deleted: 0 };
  for (const item of types) {
    const matched = Number(item.matched) || 0;
    const affected = Number(item.affected) || 0;
    totals.matched += matched;
    totals.affected += affected;
    if (item.action === 'anonymize') totals.anonymized += affected;
    if (item.action === 'delete') totals.deleted += affected;
  }
  return totals;
}

async function auditRun(pool, summary) {
  await withTransaction(pool, (client) =>
    appendAudit(client, {
      source: 'system',
      actor: 'system',
      action: 'retention.run',
      entityType: 'retention',
      context: { dry_run: summary.dryRun ? 'true' : 'false' },
      after: {
        dryRun: summary.dryRun,
        types: summary.types.map((item) => ({
          dataType: item.dataType,
          action: item.action,
          matched: item.matched ?? 0,
          affected: item.affected ?? 0,
          skipped: item.skipped ?? null,
        })),
      },
    }),
  );
}

export async function runRetention(
  pool,
  { now = new Date(), dryRun = true, batchSize = DEFAULT_RETENTION_BATCH_SIZE, types = null } = {},
) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('runRetention: нужен пул PostgreSQL.');
  }
  requireDate(now, 'runRetention: now');
  if (typeof dryRun !== 'boolean') {
    throw new TypeError('runRetention: dryRun должен быть boolean.');
  }
  requireBatchSize(batchSize);
  if (types !== null) {
    if (!Array.isArray(types) || types.some((type) => typeof type !== 'string' || type.trim() === '')) {
      throw new TypeError('runRetention: types должен быть массивом непустых строк или null.');
    }
  }

  const requestedTypes = types ? new Set(types) : null;
  const startedAt = new Date(now);
  const lockClient = await pool.connect();
  let locked = false;
  let reports = [];
  try {
    const { rows } = await lockClient.query(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [RETENTION_LOCK_KEY],
    );
    if (!rows[0].locked) {
      return {
        status: 'locked',
        dryRun,
        startedAt: iso(startedAt),
        finishedAt: iso(new Date()),
        types: [],
        totals: summarize([]),
      };
    }
    locked = true;

    const policy = await loadRetentionPolicy(pool);
    const selected = requestedTypes
      ? policy.filter((item) => requestedTypes.has(item.dataType))
      : policy;
    if (requestedTypes && selected.length !== requestedTypes.size) {
      throw new TypeError('runRetention: неизвестный тип данных в types.');
    }

    for (const item of selected) {
      reports.push(await processPolicy(pool, item, { now, dryRun, batchSize }));
    }

    const summary = {
      status: 'ok',
      dryRun,
      startedAt: iso(startedAt),
      finishedAt: iso(new Date()),
      types: reports,
      totals: summarize(reports),
    };

    if (!dryRun) {
      await auditRun(pool, summary);
      // Состояние — это последний apply: dry-run не должен стирать ошибку
      // и счётчики последнего реального запуска.
      await recordRetentionState(pool, {
        startedAt,
        finishedAt: new Date(summary.finishedAt),
        status: 'ok',
        report: { types: reports, totals: summary.totals },
      });
    }
    return summary;
  } catch (error) {
    if (locked && !dryRun) {
      await recordRetentionState(pool, {
        startedAt,
        finishedAt: new Date(),
        status: 'failed',
        report: { types: reports, totals: summarize(reports) },
        errorCode: safeErrorCode(error),
      }).catch(() => {});
    }
    throw error;
  } finally {
    if (locked) {
      let releaseError;
      try {
        await lockClient.query('SELECT pg_advisory_unlock($1)', [RETENTION_LOCK_KEY]);
      } catch (error) {
        // Соединение с блокировкой нельзя возвращать в пул.
        releaseError = error;
      }
      lockClient.release(releaseError);
    } else {
      lockClient.release();
    }
  }
}
