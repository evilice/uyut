// Пул pg, транзакции и завершение. Пул ленивый: при старте приложения
// соединение не открывается, поэтому недоступная БД не роняет процесс.
import pg from 'pg';
import { normalizeDatabaseError } from './errors.js';

const { Pool } = pg;

// Явный transaction-контекст для helper'ов, которые обязаны работать только
// внутри withTransaction (например, appendAudit). Символ выставляется после
// BEGIN и снимается до возврата клиента в пул: клиент, сохранённый после
// транзакции, больше не считается транзакционным.
export const TRANSACTION = Symbol('uyut.transaction');

const DEFAULTS = {
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
};

export function createPool({
  connectionString,
  max = DEFAULTS.max,
  idleTimeoutMillis = DEFAULTS.idleTimeoutMillis,
  connectionTimeoutMillis = DEFAULTS.connectionTimeoutMillis,
  onError,
} = {}) {
  if (!connectionString) {
    throw new Error('Не задан connectionString для PostgreSQL (DATABASE_URL).');
  }
  const pool = new Pool({
    connectionString,
    max,
    idleTimeoutMillis,
    connectionTimeoutMillis,
    application_name: 'uyut',
  });

  // У idle-клиента без обработчика 'error' роняет процесс. Логируем только код:
  // строка подключения и параметры не раскрываются. Вызывающий может передать
  // свой onError, например в общий логгер приложения.
  pool.on('error', (error) => {
    const normalized = normalizeDatabaseError(error);
    if (onError) onError(normalized);
    else console.error(`db.pool code=${normalized.code || normalized.name}`);
  });

  return pool;
}

// Запрос вне транзакции с единым форматом ошибок БД.
export async function query(pool, text, params = []) {
  try {
    return await pool.query(text, params);
  } catch (error) {
    throw normalizeDatabaseError(error);
  }
}

// Одна транзакция на выделенном клиенте. Любая ошибка откатывает всё:
// частично применённых изменений не остаётся.
export async function withTransaction(pool, fn) {
  let client;
  try {
    client = await pool.connect();
  } catch (error) {
    throw normalizeDatabaseError(error);
  }

  try {
    await client.query('BEGIN');
    client[TRANSACTION] = true;
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Соединение уже потеряно; исходная ошибка важнее ошибки ROLLBACK.
    }
    throw normalizeDatabaseError(error);
  } finally {
    delete client[TRANSACTION];
    client.release();
  }
}

export async function closePool(pool) {
  await pool.end();
}
