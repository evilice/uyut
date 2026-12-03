// Клиент MAX Bot API (общий для API и worker): очередь 2 msg/s, дедлайн
// ожидания, без retry. Токен — только в заголовке Authorization; в логи —
// лишь status/code, без текста события, токена, chat id и контактов.
import { MAX_TEXT_LENGTH } from './constants.js';

export const MAX_API_BASE = 'https://platform-api2.max.ru';

export class MaxNotConfiguredError extends Error {
  constructor() {
    super('MAX not configured');
    this.name = 'MaxNotConfiguredError';
  }
}

export class MaxDeliveryError extends Error {
  constructor(code) {
    super(`MAX delivery failed: ${code}`);
    this.name = 'MaxDeliveryError';
    this.code = code;
  }
}

export function createMaxClient(
  config,
  {
    fetchImpl = fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    timeoutMs = config.maxRequestTimeoutMs,
    logger = console,
  } = {},
) {
  const pending = [];
  let running = false;
  let closed = false;
  let lastRequestStart = 0;

  async function deliver(item) {
    // Дедлайн ожидания в очереди: просроченное событие не отправляется.
    if (Date.now() - item.enqueuedAt > config.maxQueueWaitMs) {
      throw new MaxDeliveryError('queue_timeout');
    }
    // Не чаще двух сообщений в секунду в один чат (запас 600 мс).
    const wait = lastRequestStart + config.maxMinIntervalMs - Date.now();
    if (wait > 0) await sleep(wait);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    lastRequestStart = Date.now();
    let response;
    let body;
    try {
      response = await fetchImpl(
        `${MAX_API_BASE}/messages?chat_id=${encodeURIComponent(config.maxChatId)}&disable_link_preview=true`,
        {
          method: 'POST',
          headers: {
            Authorization: config.maxToken,
            'Content-Type': 'application/json',
          },
          // Текст события — html: жирный заголовок, значения экранированы.
          body: JSON.stringify({ text: item.text, format: 'html' }),
          signal: controller.signal,
        },
      );
      // Тело читается всегда, чтобы не течь сокетами.
      body = await response.text();
    } catch (err) {
      const code = controller.signal.aborted ? 'timeout' : 'network';
      logger.warn(`max.send code=${code}`);
      throw new MaxDeliveryError('delivery');
    } finally {
      clearTimeout(timer);
    }

    let parsed = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      // не JSON — ориентируемся только на HTTP-код
    }
    const apiCode = parsed && parsed.code !== undefined ? String(parsed.code).replace(/[^\w.-]/g, '') : '';

    if (response.status === 200) {
      // 200 с не-JSON телом — прокси/WAF или сломанный ответ, а не доставка.
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        logger.warn('max.send status=200 code=invalid_response');
        throw new MaxDeliveryError('delivery');
      }
      // MAX может вернуть 200 с success:false — это не успех.
      if (parsed.success === false) {
        logger.warn(`max.send status=200 code=${apiCode || 'success_false'}`);
        // 200 с success:false — логический отказ MAX, а не сбой сети.
        // Помечаем permanent, иначе неизвестный код ретраился бы до dead.
        const error = new MaxDeliveryError(apiCode || 'payload');
        error.retryable = false;
        throw error;
      }
      return;
    }
    logger.warn(`max.send status=${response.status} code=${apiCode || '-'}`);
    if (response.status === 401) throw new MaxNotConfiguredError();
    if (response.status === 400) throw new MaxDeliveryError('payload');
    if (response.status === 403 || response.status === 404) throw new MaxDeliveryError('access');
    // 429/5xx — временная ошибка; автоматического retry нет: повтор может
    // создать дубль. Пользователь получит 503 и сможет повторить сам.
    if (response.status === 429 || response.status >= 500) throw new MaxDeliveryError('delivery');
    throw new MaxDeliveryError('access');
  }

  async function run() {
    running = true;
    try {
      while (pending.length > 0) {
        const item = pending.shift();
        try {
          await deliver(item);
          item.resolve();
        } catch (err) {
          item.reject(err);
        }
      }
    } finally {
      running = false;
    }
  }

  return {
    send(text) {
      if (!config.maxConfigured) return Promise.reject(new MaxNotConfiguredError());
      if (typeof text !== 'string' || text.length > MAX_TEXT_LENGTH) {
        return Promise.reject(new MaxDeliveryError('too_long'));
      }
      if (closed) return Promise.reject(new MaxDeliveryError('shutdown'));
      if (pending.length >= config.maxQueueLimit) {
        return Promise.reject(new MaxDeliveryError('queue_full'));
      }
      return new Promise((resolve, reject) => {
        pending.push({ text, enqueuedAt: Date.now(), resolve, reject });
        if (!running) void run();
      });
    },

    // Длина очереди + активная отправка; для /api/health и drain в release.sh.
    queueDepth() {
      return pending.length + (running ? 1 : 0);
    },

    // Отклонить ожидающие события; уже начатый fetch не отменять — дать
    // завершиться или упасть по таймауту.
    close() {
      closed = true;
      while (pending.length > 0) {
        pending.shift().reject(new MaxDeliveryError('shutdown'));
      }
    },
  };
}