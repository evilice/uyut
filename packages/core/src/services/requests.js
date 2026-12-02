// Создание заявки одной транзакцией (US-02/T-03).
//
// Вход — уже нормализованное значение request-contract.js (T-02): сервис не
// перепроверяет форму, а разрешает ссылки на услугу/ресурс, ставит подсказку
// дубля и сохраняет заявку, историю, ключ идемпотентности и аудит вместе.
// Контакты в аудит и логи не попадают.
import { createHash } from 'node:crypto';

import { appendAudit } from '../db/audit.js';
import { mapRequest } from '../db/mappers.js';
import { withTransaction } from '../db/pool.js';
import {
  deleteExpiredIdempotencyKey,
  findDuplicateRequest,
  findIdempotencyRecord,
  insertIdempotencyKey,
  insertRequest,
  insertStatusHistory,
  isIdempotencyKeyConflict,
  loadResourceCatalog,
  loadServiceCatalog,
} from '../db/requests.js';
import {
  FORM_TYPES,
  REQUEST_SOURCES,
  resolveResourceReference,
  resolveServiceReference,
} from '../domain/request-contract.js';

// Пометка в requests.dedupe_hint. Текст для админки выбирается на её слое,
// чтобы не хранить в БД пользовательские ПДн и не фиксировать формулировку.
export const DEDUPE_HINT_POSSIBLE = 'possible_duplicate';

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
export function hashRequest(value) {
  const stable = {
    source: value.source,
    formType: value.formType,
    clientName: value.clientName,
    contactType: value.contactType,
    contactValue: value.contactValue,
    comment: value.comment ?? null,
    consentVersion: value.consentVersion,
    desiredStartAt: value.desiredStartAt ?? null,
    people: value.people ?? null,
    address: value.address ?? null,
    priceSnapshot: value.priceSnapshot ?? null,
    serviceRef: value.serviceRef ?? null,
    resourceRef: value.resourceRef ?? null,
    payload: value.payload ?? null,
  };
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
  requireValueText(input.consentVersion, 'consentVersion');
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
      if (existing.request_hash !== requestHash) throw idempotencyConflict();
      return { request: mapRequest(existing), created: false };
    }

    // Истёкший ключ освобождает пару (scope, key). Сама заявка остаётся:
    // удаляется только ключ, а не история клиента.
    if (existing) await deleteExpiredIdempotencyKey(client, { scope, key, now });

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
      consentVersion: input.consentVersion,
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
        serviceId: request.serviceId,
        resourceId: request.resourceId,
        desiredStartAt: request.desiredStartAt,
        dedupeHint: request.dedupeHint,
      },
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
    if (existing.request_hash !== requestHash) throw idempotencyConflict();
    return { request: mapRequest(existing), created: false };
  }
}
