// SQL-доступ к заявкам и ключам идемпотентности (US-02/T-03).
//
// Репозиторий не решает, создавать ли заявку, и не нормализует данные:
// транзакцию и правила держит services/requests.js. Функции принимают
// клиент открытой транзакции, но умеют работать и с пулом (для повторного
// чтения ключа после гонки).
import { DEDUPE_HINT_POSSIBLE, UNTRIAGED_STATUSES } from '../domain/request-search.js';
import { DatabaseError, normalizeDatabaseError } from './errors.js';
import { mapRequest } from './mappers.js';

async function run(executor, text, params = []) {
  try {
    return await executor.query(text, params);
  } catch (error) {
    throw normalizeDatabaseError(error);
  }
}

// Ошибки записи заявок считаются в процессе по техническому коду: без SQL,
// значений и ПДн. Кумулятивно с момента старта; экспорт — в метриках
// US-23/T-04 (секция requests). Паттерн db/outbox.js и db/audit.js.
const writeErrors = new Map();

function recordWriteError(error) {
  const code =
    typeof error?.code === 'string' && error.code !== ''
      ? error.code
      : typeof error?.name === 'string' && error.name !== ''
        ? error.name
        : 'unknown';
  writeErrors.set(code, (writeErrors.get(code) ?? 0) + 1);
}

export function getRequestWriteErrors() {
  return [...writeErrors]
    .map(([code, errors]) => ({ code, errors }))
    .sort((left, right) => left.code.localeCompare(right.code));
}

async function runWrite(executor, text, params = []) {
  try {
    return await run(executor, text, params);
  } catch (error) {
    recordWriteError(error);
    throw error;
  }
}

// Справочники маленькие (мастер-классы и ресурсы), поэтому читаем их целиком:
// чистое разрешение ссылок живёт в домене и не требует SQL на каждый slug.
export async function loadServiceCatalog(executor) {
  const { rows } = await run(
    executor,
    'SELECT id, slug, title, active FROM services ORDER BY title, id',
  );
  return rows;
}

export async function loadResourceCatalog(executor) {
  const { rows } = await run(
    executor,
    'SELECT id, name, active FROM resources ORDER BY name, id',
  );
  return rows;
}

// Чтение заявки по UUID для worker'а доставки: outbox payload содержит только
// requestId, контакты и текст в очередь не дублируются.
export async function loadRequestById(executor, id) {
  const { rows } = await run(
    executor,
    'SELECT * FROM requests WHERE id = $1',
    [id],
  );
  return rows[0] ? mapRequest(rows[0]) : null;
}

// Истёкший ключ возвращается вместе с request_hash: сервис решает, вернуть
// исходную заявку, удалить ключ как устаревший или отклонить подмену данных.
export async function findIdempotencyRecord(executor, { scope, key }) {
  const { rows } = await run(
    executor,
    `SELECT k.request_hash, k.expires_at, r.*
       FROM idempotency_keys k
       JOIN requests r ON r.id = k.request_id
      WHERE k.scope = $1 AND k.key = $2`,
    [scope, key],
  );
  return rows[0] ?? null;
}

// Удаление только наблюдённого истёкшего ключа. Проверка expires_at важна для
// гонки: пока транзакция ждёт блокировку, другой запрос может закоммитить
// новый живой ключ с той же парой (scope, key). Без условия DELETE снёс бы
// ключ победителя, и повтор его запроса вернул бы чужую заявку.
export async function deleteExpiredIdempotencyKey(executor, { scope, key, now }) {
  const { rowCount } = await runWrite(
    executor,
    `DELETE FROM idempotency_keys
      WHERE scope = $1 AND key = $2 AND expires_at <= $3::timestamptz`,
    [scope, key, now],
  );
  return rowCount;
}

// Подсказка дубля — только чтение. Совпадение контакта, услуги и времени не
// блокирует новую заявку; сервис ставит пометку и продолжает создание.
export async function findDuplicateRequest(
  executor,
  { contactType, contactValue, serviceId, desiredStartAt },
) {
  const { rows } = await run(
    executor,
    `SELECT id, number, status, created_at
       FROM requests
      WHERE contact_type = $1
        AND contact_value = $2
        AND service_id IS NOT DISTINCT FROM $3::uuid
        AND desired_start_at IS NOT DISTINCT FROM $4::timestamptz
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [contactType, contactValue, serviceId, desiredStartAt],
  );
  return rows[0] ?? null;
}

export async function insertRequest(
  executor,
  {
    source,
    formType,
    clientName,
    contactType,
    contactValue,
    comment,
    payload,
    consentVersion,
    serviceId,
    resourceId,
    desiredStartAt,
    people,
    address,
    priceSnapshot,
    dedupeHint,
    createdAt,
  },
) {
  const { rows } = await runWrite(
    executor,
    `INSERT INTO requests (
       source, form_type, status, client_name, contact_type, contact_value,
       comment, payload, consent_version, service_id, resource_id,
       desired_start_at, people, address, price_snapshot, dedupe_hint, created_at
     ) VALUES (
       $1, $2, 'new', $3, $4, $5,
       $6, $7::jsonb, $8, $9, $10,
       $11, $12, $13, $14, $15, COALESCE($16::timestamptz, now())
     )
     RETURNING *`,
    [
      source,
      formType,
      clientName,
      contactType,
      contactValue,
      comment,
      JSON.stringify(payload ?? {}),
      consentVersion,
      serviceId,
      resourceId,
      desiredStartAt,
      people,
      address,
      priceSnapshot,
      dedupeHint,
      createdAt ?? null,
    ],
  );
  return rows[0];
}

// Создание — единственный переход без from_status; частичный уникальный
// индекс в БД не даст записать вторую строку создания.
export async function insertStatusHistory(executor, { requestId, actor, source }) {
  await runWrite(
    executor,
    `INSERT INTO request_status_history
       (request_id, from_status, to_status, actor, source, reason)
     VALUES ($1, NULL, 'new', $2, $3, NULL)`,
    [requestId, actor, source],
  );
}

// Блокировка строки на время перехода: статус и версия проверяются уже
// после неё, поэтому два администратора не проходят проверку одновременно.
export async function lockRequestById(executor, id) {
  const { rows } = await run(
    executor,
    'SELECT * FROM requests WHERE id = $1 FOR UPDATE',
    [id],
  );
  return rows[0] ?? null;
}

// first_response_at фиксируется при первом ответе администратора и дальше не
// перезаписывается. Системные/клиентские переходы его не выставляют.
// updated_at поднимает триггер requests_touch_updated_at, version —
// обязательный инкремент триггера requests_version_must_grow.
export async function updateRequestStatus(executor, { id, to, now, markFirstResponse }) {
  const { rows } = await runWrite(
    executor,
    `UPDATE requests
        SET status = $2,
            version = version + 1,
            first_response_at = CASE
              WHEN $3::boolean THEN COALESCE(first_response_at, $4::timestamptz)
              ELSE first_response_at
            END
      WHERE id = $1
      RETURNING *`,
    [id, to, Boolean(markFirstResponse), now],
  );
  return rows[0] ?? null;
}

// Переход пишется отдельной строкой append-only истории. from_status здесь
// всегда не NULL: создание заявки остаётся единственной строкой без него.
export async function insertStatusTransition(
  executor,
  { requestId, from, to, actor, source, reason, createdAt },
) {
  const { rows } = await runWrite(
    executor,
    `INSERT INTO request_status_history
       (request_id, from_status, to_status, actor, source, reason, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now()))
     RETURNING id`,
    [requestId, from, to, actor, source, reason, createdAt ?? null],
  );
  return rows[0];
}

export async function insertIdempotencyKey(
  executor,
  { scope, key, requestId, requestHash, expiresAt, createdAt },
) {
  await runWrite(
    executor,
    `INSERT INTO idempotency_keys
       (scope, key, request_id, request_hash, expires_at, created_at)
     VALUES ($1, $2, $3, $4, $5::timestamptz, COALESCE($6::timestamptz, now()))`,
    [scope, key, requestId, requestHash, expiresAt, createdAt ?? null],
  );
}

// Гонка двух запросов с одним ключом: второй ждёт COMMIT первого и получает
// unique violation. Сервис откатывает свою транзакцию и читает победителя.
export function isIdempotencyKeyConflict(error) {
  return (
    error instanceof DatabaseError &&
    error.code === 'PG_23505' &&
    error.cause?.constraint === 'idempotency_keys_pkey'
  );
}

// Поиск заявок (US-02/T-06). Колонки списка: без payload, comment, address и
// contact_value — ПДн не читаются из БД для выдачи списка.
const SEARCH_COLUMNS = `id, number, source, form_type, status, client_name,
  contact_type, service_id, resource_id, desired_start_at, people,
  first_response_at, dedupe_hint, assigned_to, version, created_at, updated_at`;

// Спецсимволы LIKE в пользовательском вводе — литералы, не маски.
function escapeLike(value) {
  return value.replace(/[\\%_]/g, '\\$&');
}

function buildSearchWhere(query) {
  const where = [];
  const params = [];
  const bind = (fragment, value) => {
    params.push(value);
    where.push(fragment.replace('?', `$${params.length}`));
  };

  if (query.number !== null) bind('number = ?::bigint', query.number);
  if (query.name !== null) bind('client_name ILIKE ?', `%${escapeLike(query.name)}%`);
  if (query.contact !== null) {
    if (query.contact.match === 'exact') bind('contact_value = ?', query.contact.value);
    else bind('contact_value ILIKE ?', `%${escapeLike(query.contact.value)}%`);
  }
  if (query.statuses !== null) bind('status = ANY(?::text[])', query.statuses);
  if (query.formType !== null) bind('form_type = ?', query.formType);
  if (query.source !== null) bind('source = ?', query.source);
  // Диапазоны полуоткрытые [from, to): граница дня не попадает в два дня.
  if (query.createdFrom !== null) bind('created_at >= ?::timestamptz', query.createdFrom);
  if (query.createdTo !== null) bind('created_at < ?::timestamptz', query.createdTo);
  if (query.desiredFrom !== null) bind('desired_start_at >= ?::timestamptz', query.desiredFrom);
  if (query.desiredTo !== null) bind('desired_start_at < ?::timestamptz', query.desiredTo);

  return { clause: where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '', params };
}

// Сборка параметризованных запросов из нормализованного RequestSearchQuery.
// Экспортируются для EXPLAIN-проверок планов в performance-тестах.
// Два запроса вместо count(*) OVER(): оконный count читал бы все совпавшие
// строки даже для первой страницы. Здесь страница останавливается на LIMIT
// (индексный top-N), а count идёт index-only scan. Это константа, не N+1.
export function buildSearchQuery(query) {
  const { clause, params } = buildSearchWhere(query);
  params.push(query.limit, query.offset);
  const text =
    `SELECT ${SEARCH_COLUMNS} FROM requests${clause}` +
    ` ORDER BY created_at DESC, id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`;
  return { text, params };
}

export function buildSearchCountQuery(query) {
  const { clause, params } = buildSearchWhere(query);
  return { text: `SELECT count(*)::int AS total FROM requests${clause}`, params };
}

export async function searchRequests(executor, query) {
  const items = buildSearchQuery(query);
  const count = buildSearchCountQuery(query);
  const { rows } = await run(executor, items.text, items.params);
  const totals = await run(executor, count.text, count.params);
  return { rows, total: totals.rows[0].total };
}

// Метрики очереди заявок для US-23: счётчики по статусам, дубли, возраст
// старейшей неразобранной. Два агрегата на сбор — не N+1; значения без ПДн.
export async function loadRequestQueueStats(executor, { now }) {
  const counts = await run(
    executor,
    'SELECT status, count(*)::int AS count FROM requests GROUP BY status ORDER BY status',
  );
  const { rows } = await run(
    executor,
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE dedupe_hint = $1)::int AS duplicates,
            count(*) FILTER (WHERE status = ANY($2::text[]))::int AS untriaged,
            min(created_at) FILTER (WHERE status = ANY($2::text[])) AS oldest_untriaged_at
       FROM requests`,
    [DEDUPE_HINT_POSSIBLE, UNTRIAGED_STATUSES],
  );
  const aggregate = rows[0];
  const oldest = aggregate.oldest_untriaged_at;
  return {
    statusCounts: counts.rows.map((row) => ({ status: row.status, count: row.count })),
    total: aggregate.total,
    duplicates: aggregate.duplicates,
    untriaged: aggregate.untriaged,
    oldestUntriagedAgeSec: oldest
      ? Math.max(0, Math.floor((now.getTime() - new Date(oldest).getTime()) / 1000))
      : null,
  };
}
