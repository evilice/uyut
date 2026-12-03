// Worker outbox (US-05/T-03).
//
// Забирает готовые события пачками, отдаёт их адаптеру deliver(event) и
// фиксирует результат в БД. Адаптер доставки живёт в apps/worker (T-04) и не
// знает про SQL; worker не знает про MAX.
//
// Гарантия — at-least-once. FOR UPDATE SKIP LOCKED, аренда next_attempt_at,
// продление перед каждой доставкой и fencing по claim_seq не дают двум
// процессам одновременно отправить одно событие, пока доставка короче аренды.
// Если процесс упал уже после вызова deliver, но до markOutboxSent, событие
// будет повторено: адаптер обязан дедуплицировать по event.dedupeKey (T-04).
import { classifyOutboxError } from '../domain/outbox-errors.js';
import {
  claimOutboxBatch,
  markOutboxDead,
  markOutboxFailed,
  markOutboxSent,
  renewOutboxClaim,
} from '../db/outbox.js';
import { withTransaction } from '../db/pool.js';

export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 8;
export const DEFAULT_OUTBOX_LEASE_MS = 60_000;
export const DEFAULT_OUTBOX_RETRY_BASE_MS = 1_000;
export const DEFAULT_OUTBOX_RETRY_MAX_MS = 5 * 60_000;
export const DEFAULT_OUTBOX_POLL_MS = 1_000;
export const DEFAULT_OUTBOX_BATCH_SIZE = 20;
export const DEFAULT_OUTBOX_HEARTBEAT_MS = 30_000;

// Ошибки worker'а считаются по техническому коду: без текста исключения,
// payload и ПДн. Счётчик кумулятивный с момента старта процесса.
const workerErrors = new Map();

function recordWorkerError(code) {
  workerErrors.set(code, (workerErrors.get(code) ?? 0) + 1);
}

export function getOutboxWorkerErrors() {
  return [...workerErrors]
    .map(([code, errors]) => ({ code, errors }))
    .sort((left, right) => left.code.localeCompare(right.code));
}

// Экспоненциальная задержка с jitter ±20%, ограниченная retryMaxMs. attempts —
// номер уже сделанной попытки (1 после первой ошибки).
export function retryDelayMs(
  attempts,
  { baseMs = DEFAULT_OUTBOX_RETRY_BASE_MS, maxMs = DEFAULT_OUTBOX_RETRY_MAX_MS, random = Math.random } = {},
) {
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new TypeError('retryDelayMs: attempts должен быть целым числом >= 1.');
  }
  if (!Number.isFinite(baseMs) || baseMs <= 0 || !Number.isFinite(maxMs) || maxMs <= 0) {
    throw new TypeError('retryDelayMs: baseMs и maxMs должны быть положительными числами.');
  }
  const exponent = Math.min(attempts - 1, 30);
  const nominal = Math.min(maxMs, baseMs * 2 ** exponent);
  const jitter = 0.8 + random() * 0.4;
  return Math.max(0, Math.min(maxMs, Math.round(nominal * jitter)));
}

function requireOptions({ pool, deliver, limit, leaseMs, maxAttempts, retryBaseMs, retryMaxMs, now }) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('outbox worker: нужен пул PostgreSQL.');
  }
  if (typeof deliver !== 'function') {
    throw new TypeError('outbox worker: deliver(event) должен быть функцией.');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new TypeError('outbox worker: limit должен быть целым числом от 1 до 1000.');
  }
  if (!Number.isInteger(leaseMs) || leaseMs < 1) {
    throw new TypeError('outbox worker: leaseMs должен быть целым числом >= 1.');
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) {
    throw new TypeError('outbox worker: maxAttempts должен быть целым числом от 1 до 100.');
  }
  if (!Number.isFinite(retryBaseMs) || retryBaseMs <= 0 || !Number.isFinite(retryMaxMs) || retryMaxMs <= 0) {
    throw new TypeError('outbox worker: retryBaseMs и retryMaxMs должны быть положительными.');
  }
  if (typeof now !== 'function') {
    throw new TypeError('outbox worker: now должен быть функцией, возвращающей Date.');
  }
}

function currentDate(now, caller) {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError(`${caller}: now() должен возвращать Date.`);
  }
  return value;
}

// Одна пачка: claim → deliver → sent/failed/dead. Возвращает сводку без ПДн.
export async function processOutboxBatch({
  pool,
  deliver,
  limit = DEFAULT_OUTBOX_BATCH_SIZE,
  leaseMs = DEFAULT_OUTBOX_LEASE_MS,
  maxAttempts = DEFAULT_OUTBOX_MAX_ATTEMPTS,
  retryBaseMs = DEFAULT_OUTBOX_RETRY_BASE_MS,
  retryMaxMs = DEFAULT_OUTBOX_RETRY_MAX_MS,
  now = () => new Date(),
  random = Math.random,
  logger = console,
} = {}) {
  requireOptions({ pool, deliver, limit, leaseMs, maxAttempts, retryBaseMs, retryMaxMs, now });

  const summary = { claimed: 0, sent: 0, failed: 0, dead: 0, skipped: 0, stateErrors: 0 };
  const claimed = await withTransaction(pool, (client) =>
    claimOutboxBatch(client, { limit, now: currentDate(now, 'processOutboxBatch'), leaseMs }),
  );
  summary.claimed = claimed.length;

  for (const event of claimed) {
    // Аренда истекла уже после исчерпания попыток: не отправляем снова, а
    // фиксируем dead. Это защищает от вечного цикла после падения на последней
    // попытке.
    if (event.attempts > maxAttempts) {
      try {
        const updated = await markOutboxDead(pool, event.id, {
          code: 'attempts_exhausted',
          claimSeq: event.claimSeq,
        });
        if (updated) {
          summary.dead += 1;
          logger.warn(`outbox.dead type=${event.type} code=attempts_exhausted`);
        } else {
          summary.skipped += 1;
        }
      } catch (error) {
        summary.stateErrors += 1;
        recordWorkerError('state_write');
        logger.error('outbox.dead state_write');
      }
      continue;
    }

    // Продлеваем аренду прямо перед доставкой. Если событие уже забрал другой
    // worker или оператор вернул dead-letter, этот worker не отправляет его.
    try {
      const active = await renewOutboxClaim(pool, event.id, {
        claimSeq: event.claimSeq,
        now: currentDate(now, 'processOutboxBatch'),
        leaseMs,
      });
      if (!active) {
        summary.skipped += 1;
        logger.warn(`outbox.claim type=${event.type} code=lost`);
        continue;
      }
    } catch (error) {
      summary.stateErrors += 1;
      recordWorkerError('state_write');
      logger.error('outbox.claim state_write');
      continue;
    }

    try {
      await deliver(event);
    } catch (error) {
      const classified = classifyOutboxError(error);
      recordWorkerError(classified.code);
      const exhausted = !classified.retryable || event.attempts >= maxAttempts;
      try {
        if (exhausted) {
          const updated = await markOutboxDead(pool, event.id, {
            code: classified.code,
            claimSeq: event.claimSeq,
          });
          if (updated) {
            summary.dead += 1;
            logger.warn(`outbox.dead type=${event.type} code=${classified.code}`);
          } else {
            summary.skipped += 1;
          }
        } else {
          const at = new Date(
            currentDate(now, 'processOutboxBatch').getTime() +
              retryDelayMs(event.attempts, { baseMs: retryBaseMs, maxMs: retryMaxMs, random }),
          );
          const updated = await markOutboxFailed(pool, event.id, {
            code: classified.code,
            nextAttemptAt: at,
            claimSeq: event.claimSeq,
          });
          if (updated) {
            summary.failed += 1;
            logger.warn(
              `outbox.retry type=${event.type} code=${classified.code} attempts=${event.attempts}`,
            );
          } else {
            summary.skipped += 1;
          }
        }
      } catch (stateError) {
        summary.stateErrors += 1;
        recordWorkerError('state_write');
        logger.error('outbox.failure state_write');
      }
      continue;
    }

    // Доставка уже произошла. Ошибку записи sent нельзя трактовать как отказ
    // доставки: строка останется в аренде и будет повторена, а адаптер T-04
    // дедуплицирует по dedupeKey.
    try {
      const updated = await markOutboxSent(pool, event.id, {
        now: currentDate(now, 'processOutboxBatch'),
        claimSeq: event.claimSeq,
      });
      if (updated) {
        summary.sent += 1;
      } else {
        summary.skipped += 1;
        logger.warn(`outbox.mark_sent type=${event.type} code=lost`);
      }
    } catch (error) {
      summary.stateErrors += 1;
      const code = classifyOutboxError(error).code;
      recordWorkerError(code);
      logger.error(`outbox.mark_sent type=${event.type} code=${code}`);
    }
  }

  return summary;
}

function pollDelay(ms, registerWake) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      registerWake(null);
      resolve();
    }, ms);
    registerWake(() => {
      clearTimeout(timer);
      registerWake(null);
      resolve();
    });
  });
}

// Долгоживущий цикл. stop() перестаёт брать новые события, дожидается текущую
// пачку и будит ожидание между поллами. Взятая аренда не теряется: если
// процесс всё же убьют, событие вернётся после истечения leaseMs.
export function createOutboxWorker({
  pool,
  deliver,
  pollIntervalMs = DEFAULT_OUTBOX_POLL_MS,
  batchSize = DEFAULT_OUTBOX_BATCH_SIZE,
  leaseMs = DEFAULT_OUTBOX_LEASE_MS,
  maxAttempts = DEFAULT_OUTBOX_MAX_ATTEMPTS,
  retryBaseMs = DEFAULT_OUTBOX_RETRY_BASE_MS,
  retryMaxMs = DEFAULT_OUTBOX_RETRY_MAX_MS,
  heartbeatIntervalMs = DEFAULT_OUTBOX_HEARTBEAT_MS,
  now = () => new Date(),
  random = Math.random,
  logger = console,
  onHeartbeat,
} = {}) {
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 0) {
    throw new TypeError('outbox worker: pollIntervalMs должен быть целым числом >= 0.');
  }
  if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 0) {
    throw new TypeError('outbox worker: heartbeatIntervalMs должен быть целым числом >= 0.');
  }
  if (onHeartbeat !== undefined && typeof onHeartbeat !== 'function') {
    throw new TypeError('outbox worker: onHeartbeat должен быть функцией.');
  }
  requireOptions({ pool, deliver, limit: batchSize, leaseMs, maxAttempts, retryBaseMs, retryMaxMs, now });

  let stopped = false;
  let loopPromise = null;
  let wake = null;
  let heartbeatTimer = null;
  let lastHeartbeatAt = null;
  let lastSummary = null;
  const totals = { sent: 0, failed: 0, dead: 0, stateErrors: 0 };

  function clearHeartbeatTimer() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function emitHeartbeat(force = false) {
    if (!onHeartbeat) return;
    const at = currentDate(now, 'createOutboxWorker');
    if (!force && lastHeartbeatAt && at.getTime() - lastHeartbeatAt < heartbeatIntervalMs) return;
    lastHeartbeatAt = at.getTime();
    try {
      onHeartbeat({ at: at.toISOString(), lastSummary, totals: { ...totals } });
    } catch {
      // Сбой наблюдаемости не должен останавливать доставку.
    }
  }

  async function runOnce() {
    const summary = await processOutboxBatch({
      pool,
      deliver,
      limit: batchSize,
      leaseMs,
      maxAttempts,
      retryBaseMs,
      retryMaxMs,
      now,
      random,
      logger,
    });
    totals.sent += summary.sent;
    totals.failed += summary.failed;
    totals.dead += summary.dead;
    totals.stateErrors += summary.stateErrors;
    lastSummary = summary;
    return summary;
  }

  async function loop() {
    while (!stopped) {
      let summary = null;
      try {
        summary = await runOnce();
      } catch (error) {
        const code = classifyOutboxError(error).code;
        recordWorkerError(code);
        logger.error(`outbox batch code=${code}`);
      }
      emitHeartbeat();
      if (!stopped && (summary === null || summary.claimed === 0)) {
        await pollDelay(pollIntervalMs, (fn) => {
          wake = fn;
        });
      }
    }
    emitHeartbeat(true);
  }

  return {
    start() {
      if (!loopPromise) {
        stopped = false;
        if (onHeartbeat && heartbeatIntervalMs > 0) {
          // Heartbeat не зависит от завершения пачки: зависший deliver не
          // должен выглядеть как мёртвый worker.
          heartbeatTimer = setInterval(() => emitHeartbeat(true), heartbeatIntervalMs);
          heartbeatTimer.unref?.();
        }
        loopPromise = loop().finally(() => {
          clearHeartbeatTimer();
          loopPromise = null;
        });
      }
      return loopPromise;
    },
    async stop() {
      stopped = true;
      clearHeartbeatTimer();
      if (wake) wake();
      if (loopPromise) await loopPromise;
    },
    runOnce,
    get stopped() {
      return stopped;
    },
    get lastSummary() {
      return lastSummary;
    },
    get totals() {
      return { ...totals };
    },
  };
}
