// SQL-доступ к правилам записи (US-01/T-05): ресурсы, услуги, часы,
// блокировки и настройки. Решения и валидация — в services/rules.js; здесь
// только запросы, чтобы сервис можно было проверить на тестовой БД.
import { normalizeDatabaseError } from './errors.js';

async function run(executor, text, params = []) {
  try {
    return await executor.query(text, params);
  } catch (error) {
    throw normalizeDatabaseError(error);
  }
}

export async function loadResource(executor, id) {
  const { rows } = await run(executor, 'SELECT * FROM resources WHERE id = $1', [id]);
  return rows[0] ?? null;
}

// Блокировка ресурса на время замены расписания: параллельная замена того же
// ресурса не должна перемешивать окна и аудит.
export async function lockResource(executor, id) {
  const { rows } = await run(
    executor,
    'SELECT * FROM resources WHERE id = $1 FOR UPDATE',
    [id],
  );
  return rows[0] ?? null;
}

export async function loadResourcesByIds(executor, ids) {
  if (ids.length === 0) return [];
  const { rows } = await run(
    executor,
    'SELECT * FROM resources WHERE id = ANY($1::uuid[]) ORDER BY id',
    [ids],
  );
  return rows;
}

export async function lockServiceById(executor, id) {
  const { rows } = await run(
    executor,
    'SELECT * FROM services WHERE id = $1 FOR UPDATE',
    [id],
  );
  return rows[0] ?? null;
}

// Чтение услуги без FOR UPDATE: маршрутизация доступности (US-03/T-03)
// читает услугу и не должна конкурировать с записью правил.
export async function loadServiceById(executor, id) {
  const { rows } = await run(executor, 'SELECT * FROM services WHERE id = $1', [id]);
  return rows[0] ?? null;
}

export async function loadServiceResourceIds(executor, serviceId) {
  const { rows } = await run(
    executor,
    'SELECT resource_id FROM service_resources WHERE service_id = $1 ORDER BY resource_id',
    [serviceId],
  );
  return rows.map((row) => row.resource_id);
}

// Замена связей услуги и ресурсов. Отложенный constraint-триггер проверяет
// непустую связь в конце транзакции, поэтому DELETE + INSERT безопасны.
export async function replaceServiceResources(executor, serviceId, resourceIds) {
  await run(executor, 'DELETE FROM service_resources WHERE service_id = $1', [serviceId]);
  if (resourceIds.length === 0) return;
  await run(
    executor,
    `INSERT INTO service_resources (service_id, resource_id)
     SELECT $1, unnest($2::uuid[])
     ON CONFLICT (service_id, resource_id) DO NOTHING`,
    [serviceId, resourceIds],
  );
}

// Услуги ресурса вместе со всеми их ресурсами: снимок правил должен позволять
// проверить связь, не делая N+1.
export async function loadServicesForResource(executor, resourceId) {
  const { rows } = await run(
    executor,
    `SELECT s.*, array_agg(sr.resource_id ORDER BY sr.resource_id) AS resource_ids
       FROM services s
       JOIN service_resources sr ON sr.service_id = s.id
      WHERE sr.resource_id = $1
      GROUP BY s.id
      ORDER BY s.title, s.id`,
    [resourceId],
  );
  return rows;
}

export async function updateServiceRow(
  executor,
  {
    id,
    title,
    kind,
    durationMin,
    capacityMin,
    capacityMax,
    bufferBeforeMin,
    bufferAfterMin,
    price,
    requiresAddress,
  },
) {
  const { rows } = await run(
    executor,
    `UPDATE services
        SET title = $2,
            kind = $3,
            duration_min = $4,
            capacity_min = $5,
            capacity_max = $6,
            buffer_before_min = $7,
            buffer_after_min = $8,
            price = $9,
            requires_address = $10,
            version = version + 1
      WHERE id = $1
      RETURNING *`,
    [
      id,
      title,
      kind,
      durationMin,
      capacityMin,
      capacityMax,
      bufferBeforeMin,
      bufferAfterMin,
      price,
      requiresAddress,
    ],
  );
  return rows[0] ?? null;
}

// Архивация не удаляет услугу: существующие брони и заявки остаются, новые
// рассчитываются по active = false.
export async function archiveServiceRow(executor, { id, now }) {
  const { rows } = await run(
    executor,
    `UPDATE services
        SET active = false,
            archived_at = COALESCE(archived_at, $2::timestamptz),
            version = version + 1
      WHERE id = $1
      RETURNING *`,
    [id, now],
  );
  return rows[0] ?? null;
}

// До появления bookings (US-04) будущий ангажемент виден по заявке. Для
// архивации это только предупреждение: подтверждённая заявка сохраняется.
export async function countFutureServiceCommitments(executor, { serviceId, now }) {
  const { rows } = await run(
    executor,
    `SELECT count(*)::int AS n
       FROM requests
      WHERE service_id = $1
        AND desired_start_at > $2::timestamptz
        AND status IN ('pending', 'confirmed')`,
    [serviceId, now],
  );
  return rows[0].n;
}

export async function loadWorkingHours(executor, resourceId) {
  const { rows } = await run(
    executor,
    `SELECT * FROM working_hours
      WHERE resource_id = $1
      ORDER BY day_of_week, opens_at`,
    [resourceId],
  );
  return rows;
}

export async function insertWorkingHour(executor, { resourceId, dayOfWeek, opensAt, closesAt }) {
  const { rows } = await run(
    executor,
    `INSERT INTO working_hours (resource_id, day_of_week, opens_at, closes_at)
     VALUES ($1, $2, $3::time, $4::time)
     RETURNING *`,
    [resourceId, dayOfWeek, opensAt, closesAt],
  );
  return rows[0];
}

export async function deleteWorkingHour(executor, id) {
  const { rows } = await run(
    executor,
    'DELETE FROM working_hours WHERE id = $1 RETURNING *',
    [id],
  );
  return rows[0] ?? null;
}

// Выражение range должно совпадать с GiST-индексом 0002_core_rules.sql.
export async function loadCalendarBlocksForRange(
  executor,
  { resourceId, startsAt, endsAt },
) {
  const { rows } = await run(
    executor,
    `SELECT * FROM calendar_blocks
      WHERE resource_id = $1
        AND tstzrange(starts_at, ends_at, '[)') && tstzrange($2::timestamptz, $3::timestamptz, '[)')
      ORDER BY starts_at, id`,
    [resourceId, startsAt, endsAt],
  );
  return rows;
}

export async function lockCalendarBlockById(executor, id) {
  const { rows } = await run(
    executor,
    'SELECT * FROM calendar_blocks WHERE id = $1 FOR UPDATE',
    [id],
  );
  return rows[0] ?? null;
}

export async function insertCalendarBlock(
  executor,
  { resourceId, startsAt, endsAt, kind, note, createdBy },
) {
  const { rows } = await run(
    executor,
    `INSERT INTO calendar_blocks (resource_id, starts_at, ends_at, kind, note, created_by)
     VALUES ($1, $2::timestamptz, $3::timestamptz, $4, $5, $6)
     RETURNING *`,
    [resourceId, startsAt, endsAt, kind, note, createdBy],
  );
  return rows[0];
}

export async function deleteCalendarBlock(executor, id) {
  const { rows } = await run(
    executor,
    'DELETE FROM calendar_blocks WHERE id = $1 RETURNING *',
    [id],
  );
  return rows[0] ?? null;
}

export async function loadSettings(executor) {
  const { rows } = await run(executor, 'SELECT * FROM settings ORDER BY key');
  return rows;
}

export async function loadSetting(executor, key) {
  const { rows } = await run(executor, 'SELECT * FROM settings WHERE key = $1', [key]);
  return rows[0] ?? null;
}

// Transaction-scoped advisory lock по ключу: сериализует create/update
// настройки, чтобы две параллельные операции не решали судьбу строки
// независимо. Освобождается при COMMIT/ROLLBACK.
export async function lockSettingKey(executor, key) {
  await run(executor, 'SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
}

export async function lockSetting(executor, key) {
  const { rows } = await run(
    executor,
    'SELECT * FROM settings WHERE key = $1 FOR UPDATE',
    [key],
  );
  return rows[0] ?? null;
}

export async function insertSetting(executor, { key, value, updatedBy }) {
  const { rows } = await run(
    executor,
    `INSERT INTO settings (key, value, updated_by)
     VALUES ($1, $2::jsonb, $3)
     RETURNING *`,
    [key, JSON.stringify(value), updatedBy],
  );
  return rows[0];
}

// WHERE version = $4 — backstop к FOR UPDATE: запись не пройдёт, даже если
// блокировку когда-нибудь снимут. Триггер archive_setting_version сам
// сохранит предыдущее значение и потребует роста version.
export async function updateSettingVersioned(
  executor,
  { key, value, updatedBy, expectedVersion },
) {
  const { rows } = await run(
    executor,
    `UPDATE settings
        SET value = $2::jsonb, version = version + 1, updated_by = $3
      WHERE key = $1 AND version = $4
      RETURNING *`,
    [key, JSON.stringify(value), updatedBy, expectedVersion],
  );
  return rows[0] ?? null;
}
