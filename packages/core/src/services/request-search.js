// Поиск заявок и метрики очереди (US-02/T-06).
//
// Сервисный уровень для админки: HTTP-маршруты появятся в US-11/US-13 и
// вызовут эти функции после проверки роли. Публичного маршрута нет.
// Чтение без транзакции: страница и total — два индексных запроса; при
// параллельных записях total может чуть расходиться со страницей — для
// админского списка это допустимо.
import { mapRequestListItem } from '../db/mappers.js';
import {
  loadRequestQueueStats,
  searchRequests as searchRequestRows,
} from '../db/requests.js';
import { normalizeSearchQuery } from '../domain/request-search.js';

export async function searchRequests(input, { pool } = {}) {
  if (!pool || typeof pool.query !== 'function') {
    throw new TypeError('searchRequests: нужен пул PostgreSQL (options.pool).');
  }
  const query = normalizeSearchQuery(input);
  const { rows, total } = await searchRequestRows(pool, query);
  return {
    items: rows.map(mapRequestListItem),
    total,
    limit: query.limit,
    offset: query.offset,
  };
}

// Метрики очереди для разбора входящих и US-23: счётчики по статусам,
// дубли, возраст старейшей неразобранной заявки. Только числа и статусы.
export async function getRequestQueueStats(pool, { now = new Date() } = {}) {
  if (!pool || typeof pool.query !== 'function') {
    throw new TypeError('getRequestQueueStats: нужен пул PostgreSQL (pool).');
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new TypeError('getRequestQueueStats: options.now должен быть Date.');
  }
  return loadRequestQueueStats(pool, { now });
}
