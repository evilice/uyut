// Пересоздание схемы public для локальной разработки и тестовой БД.
// База данных не удаляется: это позволяет работать без прав CREATEDB.
import { normalizeDatabaseError } from './errors.js';

export async function resetDatabase(pool) {
  let client;
  try {
    client = await pool.connect();
  } catch (error) {
    throw normalizeDatabaseError(error);
  }

  try {
    // DDL в PostgreSQL транзакционен: при сбое схема не останется удалённой.
    await client.query('BEGIN');
    try {
      await client.query('DROP SCHEMA IF EXISTS public CASCADE');
      await client.query('CREATE SCHEMA public');
      await client.query('COMMIT');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Соединение уже потеряно; исходная ошибка важнее.
      }
      throw normalizeDatabaseError(error);
    }
  } catch (error) {
    throw normalizeDatabaseError(error);
  } finally {
    client.release();
  }
}
