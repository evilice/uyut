// Создание заявки одной транзакцией (US-02/T-03).
//
// Вход — уже нормализованное значение request-contract.js (T-02): сервис не
// перепроверяет форму, а разрешает ссылки на услугу/ресурс, ставит подсказку
// дубля и сохраняет заявку, историю, ключ идемпотентности, аудит и
// outbox-событие вместе. Контакты в аудит, логи и payload не попадают.
import { createHash } from 'node:crypto';

import { AUDIT_SOURCES, appendAudit } from '../db/audit.js';
import { loadActiveConsentVersion } from '../db/consent.js';
import { mapRequest } from '../db/mappers.js';
import { enqueueOutbox } from '../db/outbox.js';
import { withTransaction } from '../db/pool.js';
import {
  deleteExpiredIdempotencyKey,
  findDuplicateRequest,
  findIdempotencyRecord,
  insertIdempotencyKey,
  insertRequest,
  insertStatusHistory,
  insertStatusTransition,
  isIdempotencyKeyConflict,
  loadResourceCatalog,
  loadServiceCatalog,
  lockRequestById,
  updateRequestStatus,
} from '../db/requests.js';
import {
  FORM_TYPES,
  REQUEST_SOURCES,
  resolveResourceReference,
  resolveServiceReference,
} from '../domain/request-contract.js';
import { DEDUPE_HINT_POSSIBLE } from '../domain/request-search.js';
import { OUTBOX_EVENT_TYPES } from '../domain/outbox-events.js';
import {
  STATUS_HISTORY_SOURCES,
  STATUS_TRANSITION,
  classifyStatusTransition,
  sanitizeHistoryReason,
} from '../domain/request-status.js';

// Пометка дубля переехала в домен (US-02/T-06): её используют и создание
// заявки, и признаки списка. Ре-экспорт сохраняет прежний путь импорта.
export { DEDUPE_HINT_POSSIBLE } from '../domain/request-search.js';

export const DEFAULT_IDEMPOTENCY_SCOPE = 'requests.create';
// Повтор формы/retry должен переживать короткий сетевой сбой. Очистку
// истёкших ключей и согласование срока с retention ведёт TD-012.
export const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

const MAX_IDEMPOTENCY_SCOPE_LENGTH = 64;
const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

export class RequestServiceError extends Error {
  constructor(code, message, { status = 409, field = null } = {}) {
    super(message);
    this.name = 'RequestServiceError';
    this.code = code;
    this.status = status;
    this.field = field;
  }
}

// Стабильный JSON для request_hash: порядок ключей формы не должен превращать
// повторную отправку в конфликт идемпотентности.
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

// Хеш идемпотентности строится по клиентскому смыслу заявки, а не по
// серверному разрешению ссылок. Иначе засеянный между повторами справочник
// менял бы serviceId и превращал тот же повтор в 409. Raw payload входит в
// хеш, поэтому подмена данных под тем же ключом по-прежнему ловится.
// Версия согласия тоже серверная (активная редакция на момент сохранения):
// её активация не должна превращать повтор того же запроса в 409.
export function hashRequest(value, { consentVersion } = {}) {
  const stable = {
    source: value.source,
    formType: value.formType,
    clientName: value.clientName,
    contactType: value.contactType,
    contactValue: value.contactValue,
    comment: value.comment ?? null,
    desiredStartAt: value.desiredStartAt ?? null,
    people: value.people ?? null,
    address: value.address ?? null,
    priceSnapshot: value.priceSnapshot ?? null,
    serviceRef: value.serviceRef ?? null,
    resourceRef: value.resourceRef ?? null,
    payload: value.payload ?? null,
  };
  // Второй формат — совместимость с ключами, созданными до US-24/T-01: тогда
  // версия согласия входила в хеш. Новые ключи её не содержат (value выше).
  if (consentVersion !== undefined) stable.consentVersion = consentVersion;
  return createHash('sha256').update(canonicalJson(stable)).digest('hex');
}

function requireIdempotency(scope, key) {
  if (typeof key !== 'string' || key.trim() === '') {
    throw new RequestServiceError(
      'idempotency_key_required',
      'Не указан Idempotency-Key.',
      { status: 400, field: 'Idempotency-Key' },
    );
  }
  if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new RequestServiceError(
      'idempotency_key_invalid',
      'Idempotency-Key слишком длинный.',
      { status: 400, field: 'Idempotency-Key' },
    );
  }
  if (
    typeof scope !== 'string' ||
    scope.trim() === '' ||
    scope.length > MAX_IDEMPOTENCY_SCOPE_LENGTH
  ) {
    throw new TypeError('createRequest: idempotencyScope должен быть непустой строкой до 64 символов.');
  }
}

function requireValueText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`createRequest: input.${field} должен быть непустой строкой.`);
  }
}

function requireValue(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('createRequest: input должен быть нормализованным значением заявки.');
  }
  if (!REQUEST_SOURCES.includes(input.source)) {
    throw new TypeError('createRequest: input.source должен быть site или admin.');
  }
  if (!FORM_TYPES.includes(input.formType)) {
    throw new TypeError('createRequest: input.formType неизвестен.');
  }
  requireValueText(input.clientName, 'clientName');
  requireValueText(input.contactType, 'contactType');
  requireValueText(input.contactValue, 'contactValue');
}

// Ключи до выката US-24/T-01 хешировали версию согласия; принимаем оба
// формата, иначе повтор запроса в первые сутки после выката дал бы 409.
function sameRequestHash(existing, input, requestHash) {
  return (
    existing.request_hash === requestHash ||
    existing.request_hash === hashRequest(input, {
      consentVersion: existing.consent_version,
    })
  );
}

function idempotencyConflict() {
  return new RequestServiceError(
    'idempotency_conflict',
    'Этот Idempotency-Key уже использован для другой заявки.',
    { status: 409, field: 'Idempotency-Key' },
  );
}

function resolveActor(input, actor) {
  if (actor === undefined || actor === null) {
    return input.source === 'site' ? 'client' : undefined;
  }
  if (typeof actor !== 'string' || actor.trim() === '') {
    throw new TypeError('createRequest: actor должен быть непустой строкой.');
  }
  return actor;
}

function auditSourceFor(input, override) {
  if (override !== undefined) return override;
  return input.source === 'admin' ? 'admin_ui' : 'system';
}

export async function createRequest(
  input,
  {
    pool,
    idempotencyKey,
    actor,
    now = new Date(),
    idempotencyScope = DEFAULT_IDEMPOTENCY_SCOPE,
    idempotencyTtlMs = DEFAULT_IDEMPOTENCY_TTL_MS,
    auditSource,
  } = {},
) {
  requireValue(input);
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('createRequest: нужен пул PostgreSQL (options.pool).');
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new TypeError('createRequest: options.now должен быть Date.');
  }
  requireIdempotency(idempotencyScope, idempotencyKey);
  if (!Number.isFinite(idempotencyTtlMs) || idempotencyTtlMs <= 0) {
    throw new TypeError('createRequest: idempotencyTtlMs должен быть положительным числом.');
  }

  const requestHash = hashRequest(input);
  const historyActor = resolveActor(input, actor);
  if (historyActor === undefined) {
    throw new TypeError('createRequest: для заявки администратора нужен actor.');
  }
  const scope = idempotencyScope;
  const key = idempotencyKey;
  const expiresAt = new Date(now.getTime() + idempotencyTtlMs);

  const withinTransaction = async (client) => {
    const existing = await findIdempotencyRecord(client, { scope, key });

    // Живой ключ — повтор: возвращаем исходную заявку, вторую историю не пишем.
    if (existing && new Date(existing.expires_at) > now) {
      if (!sameRequestHash(existing, input, requestHash)) throw idempotencyConflict();
      return { request: mapRequest(existing), created: false };
    }

    // Истёкший ключ освобождает пару (scope, key). Сама заявка остаётся:
    // удаляется только ключ, а не история клиента.
    if (existing) await deleteExpiredIdempotencyKey(client, { scope, key, now });

    // Версию согласия выбирает сервер: активная редакция из реестра на момент
    // сохранения. Без неё заявку писать нельзя — это не ошибка клиента.
    const consentVersion = await loadActiveConsentVersion(client);
    if (consentVersion === null) {
      throw new RequestServiceError(
        'consent_unavailable',
        'Активная версия согласия не настроена.',
        { status: 503 },
      );
    }

    const services = await loadServiceCatalog(client);
    const resources = await loadResourceCatalog(client);
    const service = resolveServiceReference(
      input.serviceId ?? input.serviceSlug ?? input.serviceRef ?? null,
      services,
    );
    const resource = resolveResourceReference(input.resourceRef ?? null, resources);
    const serviceId = service?.id ?? null;
    const desiredStartAt = input.desiredStartAt ?? null;

    const duplicate = await findDuplicateRequest(client, {
      contactType: input.contactType,
      contactValue: input.contactValue,
      serviceId,
      desiredStartAt,
    });

    const row = await insertRequest(client, {
      source: input.source,
      formType: input.formType,
      clientName: input.clientName,
      contactType: input.contactType,
      contactValue: input.contactValue,
      comment: input.comment ?? null,
      payload: input.payload ?? {},
      consentVersion,
      serviceId,
      resourceId: resource?.id ?? null,
      desiredStartAt,
      people: input.people ?? 1,
      address: input.address ?? null,
      priceSnapshot: input.priceSnapshot ?? null,
      dedupeHint: duplicate ? DEDUPE_HINT_POSSIBLE : null,
      createdAt: now,
    });
    const request = mapRequest(row);

    await insertStatusHistory(client, {
      requestId: request.id,
      actor: historyActor,
      source: request.source,
    });
    await insertIdempotencyKey(client, {
      scope,
      key,
      requestId: request.id,
      requestHash,
      expiresAt,
      createdAt: now,
    });

    // Аудит: только ID, источник и служебные поля. Контакт, имя и комментарий
    // остаются в заявке и в audit_events не дублируются.
    await appendAudit(client, {
      actor: historyActor,
      source: auditSourceFor(input, auditSource),
      action: 'request.create',
      entityType: 'request',
      entityId: request.id,
      after: {
        id: request.id,
        number: request.number,
        source: request.source,
        formType: request.formType,
        status: request.status,
        consentVersion: request.consentVersion,
        serviceId: request.serviceId,
        resourceId: request.resourceId,
        desiredStartAt: request.desiredStartAt,
        dedupeHint: request.dedupeHint,
      },
    });

    // Событие для MAX/card-пайплайна в той же транзакции: потребитель читает
    // контакты по requestId, поэтому в payload их нет. dedupe_key — сама
    // заявка: повтор createRequest не создаёт второе событие.
    await enqueueOutbox(client, {
      type: OUTBOX_EVENT_TYPES.REQUEST_CREATED,
      version: 1,
      dedupeKey: `request.created:${request.id}`,
      payload: {
        requestId: request.id,
        status: request.status,
        source: request.source,
        formType: request.formType,
        serviceId: request.serviceId,
        resourceId: request.resourceId,
      },
      occurredAt: now,
    });

    return { request, created: true };
  };

  try {
    return await withTransaction(pool, withinTransaction);
  } catch (error) {
    if (!isIdempotencyKeyConflict(error)) throw error;

    // Параллельный запрос успел закоммитить ключ. Наша транзакция откатилась
    // целиком; читаем победителя и ведём себя как при обычном повторе.
    const existing = await findIdempotencyRecord(pool, { scope, key });
    if (!existing) throw error;
    if (!sameRequestHash(existing, input, requestHash)) throw idempotencyConflict();
    return { request: mapRequest(existing), created: false };
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// first_response_at — метрика первого ответа администратора. Прямые
// административные действия и подтверждённые AI-команды (US-14/T-07) её
// запускают; системные и клиентские переходы (конфликт слота, сайт) — нет.
const ADMIN_RESPONSE_SOURCES = new Set([
  'admin',
  'admin_ui',
  'max_callback',
  'max_text',
  'ai',
]);

function notFound() {
  return new RequestServiceError('not_found', 'Заявка не найдена.', { status: 404 });
}

function invalidTransition() {
  return new RequestServiceError(
    'invalid_transition',
    'Недопустимый переход статуса заявки.',
    { status: 409 },
  );
}

function versionConflict() {
  return new RequestServiceError(
    'version_conflict',
    'Заявка уже изменена. Обновите данные и повторите действие.',
    { status: 409 },
  );
}

// audit_events.source уже, чем request_status_history.source: client-переходы
// не должны создавать новый источник аудита. admin/site маппятся на
// существующие значения, остальные источники совпадают.
function auditSourceForTransition(source) {
  if (AUDIT_SOURCES.has(source)) return source;
  return source === 'admin' ? 'admin_ui' : 'system';
}

// Переход статуса заявки (US-02/T-04).
//
// Одна транзакция: FOR UPDATE, проверка допустимости и expectedVersion,
// UPDATE с version + 1, append-only история и аудит. Повтор в тот же статус —
// no-op без истории, аудита и роста версии, но только при актуальной версии:
// устаревший клиент получает 409 и перечитывает заявку.
export async function transitionRequest(
  id,
  to,
  {
    pool,
    actor,
    source,
    reason = null,
    expectedVersion,
    inputHash = null,
    now = new Date(),
  } = {},
) {
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw notFound();
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('transitionRequest: нужен пул PostgreSQL (options.pool).');
  }
  if (typeof actor !== 'string' || actor.trim() === '') {
    throw new TypeError('transitionRequest: actor должен быть непустой строкой.');
  }
  if (!STATUS_HISTORY_SOURCES.includes(source)) {
    throw new TypeError(
      `transitionRequest: source должен быть одним из: ${STATUS_HISTORY_SOURCES.join(', ')}.`,
    );
  }
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new TypeError('transitionRequest: expectedVersion должен быть целым числом >= 1.');
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new TypeError('transitionRequest: options.now должен быть Date.');
  }
  if (reason !== null && typeof reason !== 'string') {
    throw new TypeError('transitionRequest: reason должен быть строкой или null.');
  }
  if (inputHash !== null && typeof inputHash !== 'string') {
    throw new TypeError('transitionRequest: inputHash должен быть строкой или null.');
  }

  const withinTransaction = async (client) => {
    const row = await lockRequestById(client, id);
    if (!row) throw notFound();

    const transition = classifyStatusTransition(row.status, to);
    if (transition === STATUS_TRANSITION.INVALID) throw invalidTransition();

    // Версия проверяется до no-op: параллельный переход с той же версией
    // должен получить 409, а не молчаливое подтверждение чужого решения.
    if (row.version !== expectedVersion) throw versionConflict();

    if (transition === STATUS_TRANSITION.NOOP) {
      return { request: mapRequest(row), changed: false, event: null };
    }

    const historyReason = sanitizeHistoryReason(reason, {
      source,
      clientName: row.client_name,
    });

    const updated = await updateRequestStatus(client, {
      id,
      to,
      now,
      markFirstResponse: ADMIN_RESPONSE_SOURCES.has(source),
    });
    if (!updated) throw notFound();

    await insertStatusTransition(client, {
      requestId: id,
      from: row.status,
      to,
      actor,
      source,
      reason: historyReason,
      createdAt: now,
    });

    // В аудит только статус и версия: причина уже очищена для истории, но
    // свободный текст в append-only audit_events не дублируется.
    await appendAudit(client, {
      actor,
      source: auditSourceForTransition(source),
      action: 'request.status_change',
      entityType: 'request',
      entityId: id,
      inputHash,
      before: { status: row.status, version: row.version },
      after: {
        status: updated.status,
        version: updated.version,
      },
    });

    // Одно событие на новую версию: повтор с тем же переходом до enqueue не
    // доходит (no-op выше), а повторная доставка/ретрай не создаёт второе
    // событие благодаря dedupe_key. Payload — только статусы и версия.
    await enqueueOutbox(client, {
      type: OUTBOX_EVENT_TYPES.REQUEST_STATUS_CHANGED,
      version: 1,
      dedupeKey: `request.status_changed:${id}:${updated.version}`,
      payload: {
        requestId: id,
        from: row.status,
        to,
        version: updated.version,
      },
      occurredAt: now,
    });

    return {
      request: mapRequest(updated),
      changed: true,
      event: {
        requestId: id,
        from: row.status,
        to,
        actorId: actor,
        source,
        reason: historyReason,
      },
    };
  };

  return withTransaction(pool, withinTransaction);
}
