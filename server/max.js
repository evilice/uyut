// Клиент MAX Bot API (каркас B1; реализация — B6).
// API base фиксирован и в env не выносится; для тестов клиент принимает fetchImpl.
export const MAX_API_BASE = 'https://platform-api2.max.ru';

export function createMaxClient(config, { fetchImpl = fetch, sleep, timeoutMs, logger = console } = {}) {
  // TODO(B6): очередь не чаще 2 msg/s (maxMinIntervalMs, maxQueueLimit,
  // maxQueueWaitMs), запросы с таймаутом maxRequestTimeoutMs, queueDepth, drain.
  return {
    async send() {
      throw new Error('MAX-клиент ещё не реализован (B6).');
    },
  };
}