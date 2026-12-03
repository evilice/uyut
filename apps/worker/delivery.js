// Сборка адаптера доставки события в MAX (US-05/T-04).
//
// Общий клиент MAX и рендер лежат в packages/max/src: API и worker
// используют один и тот же лимит 2 msg/s на процесс и один формат события.
import { createMaxClient } from '../../packages/max/src/client.js';
import { createMaxDelivery } from '../../packages/max/src/delivery.js';

export function createDelivery({ config, pool, logger = console, client } = {}) {
  const maxClient = client ?? createMaxClient(config, { logger });
  const deliver = createMaxDelivery({ pool, client: maxClient, logger });

  // Для graceful shutdown: отклоняем ещё не начатые отправки. Активный fetch
  // завершится сам по таймауту MAX_REQUEST_TIMEOUT_MS.
  return Object.assign(deliver, {
    close() {
      if (typeof maxClient.close === 'function') maxClient.close();
    },
  });
}
