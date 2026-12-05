// Heartbeat worker'а в БД (US-23/T-03): /api/ready и worker health читают
// свежесть last_seen_at. ПДн нет: идентификатор процесса и время.
import { query } from '../db/pool.js';

export const DEFAULT_WORKER_ID = 'outbox';

const UPSERT_SQL = `
  INSERT INTO worker_heartbeats (worker_id, last_seen_at)
  VALUES ($1, $2::timestamptz)
  ON CONFLICT (worker_id) DO UPDATE
  SET last_seen_at = GREATEST(worker_heartbeats.last_seen_at, EXCLUDED.last_seen_at)
`;

function requirePool(pool, caller) {
  if (!pool || typeof pool.query !== 'function') {
    throw new TypeError(`${caller}: нужен пул или клиент PostgreSQL.`);
  }
}

function requireWorkerId(workerId, caller) {
  if (typeof workerId !== 'string' || workerId.trim() === '' || workerId.length > 64) {
    throw new TypeError(`${caller}: workerId — непустая строка до 64 символов.`);
  }
}

function requireDate(now, caller) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new TypeError(`${caller}: now должен быть Date.`);
  }
}

// GREATEST в upsert: рассинхрон часов не отбрасывает свежесть назад (TD-018).
export async function recordWorkerHeartbeat(
  pool,
  { workerId = DEFAULT_WORKER_ID, now = new Date() } = {},
) {
  requirePool(pool, 'recordWorkerHeartbeat');
  requireWorkerId(workerId, 'recordWorkerHeartbeat');
  requireDate(now, 'recordWorkerHeartbeat');
  await query(pool, UPSERT_SQL, [workerId, now.toISOString()]);
}

export async function getWorkerHeartbeat(pool, { workerId = DEFAULT_WORKER_ID } = {}) {
  requirePool(pool, 'getWorkerHeartbeat');
  requireWorkerId(workerId, 'getWorkerHeartbeat');
  const { rows } = await query(
    pool,
    'SELECT worker_id, last_seen_at FROM worker_heartbeats WHERE worker_id = $1',
    [workerId],
  );
  if (!rows[0]) return null;
  return { workerId: rows[0].worker_id, lastSeenAt: rows[0].last_seen_at };
}