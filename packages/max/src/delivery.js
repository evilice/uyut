// Адаптер outbox → MAX (US-05/T-04).
//
// Worker отдаёт событие целиком; здесь решается, какой текст отправить.
// Payload outbox не содержит контактов, поэтому request.* читаются из БД по
// requestId, рендерятся общим форматом и только потом уходят в клиент MAX.
// Секреты, chat id и текст события не логируются: только тип и код.
//
// Гарантия outbox — at-least-once. Если процесс упал между отправкой и
// markOutboxSent, событие будет повторено; in-memory dedupe по dedupeKey
// гасит повтор в пределах жизни процесса. Durable-дедупликация появится
// вместе с карточками US-07 (message_id/редактирование).
import {
  OUTBOX_EVENT_CATALOG,
  OUTBOX_EVENT_TYPES,
  normalizeOutboxEvent,
} from '../../core/src/domain/outbox-events.js';
import { loadRequestById } from '../../core/src/db/requests.js';
import {
  renderAlertRaised,
  renderRequestCreated,
  renderRequestStatusChanged,
} from './message.js';

const MAX_DEDUPE_ENTRIES = 1000;

export class MaxAdapterError extends Error {
  constructor(code, message, { retryable = false } = {}) {
    super(message);
    this.name = 'MaxAdapterError';
    this.code = code;
    this.retryable = retryable;
  }
}

function requireOptions({ pool, client, now, maxDedupeEntries }) {
  if (!pool || typeof pool.query !== 'function') {
    throw new TypeError('max delivery: нужен пул PostgreSQL.');
  }
  if (!client || typeof client.send !== 'function') {
    throw new TypeError('max delivery: нужен клиент MAX с методом send(text).');
  }
  if (typeof now !== 'function') {
    throw new TypeError('max delivery: now должен быть функцией, возвращающей Date.');
  }
  if (!Number.isInteger(maxDedupeEntries) || maxDedupeEntries < 1) {
    throw new TypeError('max delivery: maxDedupeEntries должен быть целым числом >= 1.');
  }
}

function requireEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw new MaxAdapterError('invalid_payload', 'Событие outbox некорректно.');
  }
  if (
    typeof event.type !== 'string' ||
    !Object.hasOwn(OUTBOX_EVENT_CATALOG, event.type)
  ) {
    throw new MaxAdapterError(
      'unsupported_type',
      'Нет обработчика события outbox.',
    );
  }
  // Каталог — единственный источник допустимых полей payload. Повторная
  // проверка защищает worker от испорченной строки в БД: битый UUID или
  // пропущенное обязательное поле не должны уходить в SQL и ретраиться.
  try {
    const normalized = normalizeOutboxEvent({
      type: event.type,
      version: event.version,
      dedupeKey: event.dedupeKey,
      payload: event.payload,
      occurredAt: event.occurredAt,
    });
    return { ...event, ...normalized };
  } catch {
    throw new MaxAdapterError(
      'invalid_payload',
      'Payload события outbox некорректен.',
    );
  }
}

function currentDate(now) {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError('max delivery: now() должен возвращать Date.');
  }
  return value;
}

export function createMaxDelivery({
  pool,
  client,
  logger = console,
  now = () => new Date(),
  maxDedupeEntries = MAX_DEDUPE_ENTRIES,
} = {}) {
  requireOptions({ pool, client, now, maxDedupeEntries });

  // dedupeKey → Promise. Успешная доставка остаётся в памяти как resolved
  // Promise; ошибка удаляется, чтобы следующий retry действительно повторил
  // отправку. Размер ограничен: worker обрабатывает события последовательно.
  const delivered = new Map();

  async function loadRequest(event) {
    const request = await loadRequestById(pool, event.payload.requestId);
    if (!request) {
      throw new MaxAdapterError(
        'request_missing',
        'Заявка из события outbox не найдена.',
      );
    }
    return request;
  }

  async function sendOnce(event) {
    switch (event.type) {
      case OUTBOX_EVENT_TYPES.REQUEST_CREATED: {
        const request = await loadRequest(event);
        const rendered = renderRequestCreated(request, { now: currentDate(now) });
        if (rendered.truncated) logger.warn('max.message_truncated');
        await client.send(rendered.text);
        return;
      }
      case OUTBOX_EVENT_TYPES.REQUEST_STATUS_CHANGED: {
        const request = await loadRequest(event);
        const rendered = renderRequestStatusChanged(request, event.payload);
        if (rendered.truncated) logger.warn('max.message_truncated');
        await client.send(rendered.text);
        return;
      }
      case OUTBOX_EVENT_TYPES.ALERT_RAISED: {
        const rendered = renderAlertRaised(event.payload);
        if (rendered.truncated) logger.warn('max.message_truncated');
        await client.send(rendered.text);
        return;
      }
      default:
        throw new MaxAdapterError(
          'unsupported_type',
          `Нет обработчика события outbox "${event.type}".`,
        );
    }
  }

  async function deliver(event) {
    const safeEvent = requireEvent(event);
    const previous = delivered.get(safeEvent.dedupeKey);
    if (previous) return previous;

    const task = sendOnce(safeEvent);
    delivered.set(safeEvent.dedupeKey, task);
    // Не даём карте расти вместе с историей отправок. Самый старый ключ
    // вытесняется; при последовательной обработке он уже завершён.
    if (delivered.size > maxDedupeEntries) {
      for (const key of delivered.keys()) {
        if (key !== safeEvent.dedupeKey) {
          delivered.delete(key);
          break;
        }
      }
    }

    try {
      await task;
    } catch (error) {
      delivered.delete(safeEvent.dedupeKey);
      throw error;
    }
    // Заменяем promise на уже завершённый: повтор после успеха не шлёт снова.
    delivered.set(safeEvent.dedupeKey, Promise.resolve());
  }

  return deliver;
}
