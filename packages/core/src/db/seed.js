// SQL-доступ сида каталога услуг (US-01/T-04). Решения и отчёт — в
// services/seed.js; здесь только запросы, чтобы seed было легко проверить
// на тестовой БД и переиспользовать в CLI.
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

export async function insertResource(executor, { id, name }) {
  const { rows } = await run(
    executor,
    'INSERT INTO resources (id, name) VALUES ($1, $2) RETURNING *',
    [id, name],
  );
  return rows[0];
}

export async function loadServicesBySlugs(executor, slugs) {
  const { rows } = await run(
    executor,
    'SELECT * FROM services WHERE slug = ANY($1::text[]) ORDER BY slug',
    [slugs],
  );
  return rows;
}

export async function insertService(executor, service) {
  const { rows } = await run(
    executor,
    `INSERT INTO services (
       slug, title, kind, duration_min, capacity_min, capacity_max,
       buffer_before_min, buffer_after_min, price, requires_address
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING *`,
    [
      service.slug,
      service.title,
      service.kind,
      service.durationMin,
      service.capacityMin,
      service.capacityMax,
      service.bufferBeforeMin,
      service.bufferAfterMin,
      service.price,
      service.requiresAddress,
    ],
  );
  return rows[0];
}

export async function linkServiceToResource(executor, serviceId, resourceId) {
  await run(
    executor,
    `INSERT INTO service_resources (service_id, resource_id)
     VALUES ($1, $2)
     ON CONFLICT (service_id, resource_id) DO NOTHING`,
    [serviceId, resourceId],
  );
}

export async function loadWorkingHours(executor, resourceId) {
  const { rows } = await run(
    executor,
    'SELECT * FROM working_hours WHERE resource_id = $1 ORDER BY day_of_week',
    [resourceId],
  );
  return rows;
}

export async function insertWorkingHours(executor, resourceId, days, opensAt, closesAt) {
  const { rowCount } = await run(
    executor,
    `INSERT INTO working_hours (resource_id, day_of_week, opens_at, closes_at)
     SELECT $1, day, $2::time, $3::time
       FROM unnest($4::smallint[]) AS day`,
    [resourceId, opensAt, closesAt, days],
  );
  return rowCount;
}

export async function loadSetting(executor, key) {
  const { rows } = await run(executor, 'SELECT * FROM settings WHERE key = $1', [key]);
  return rows[0] ?? null;
}

export async function insertSetting(executor, { key, value, updatedBy }) {
  const { rows } = await run(
    executor,
    `INSERT INTO settings (key, value, updated_by)
     VALUES ($1, $2, $3)
     RETURNING *`,
    [key, value, updatedBy],
  );
  return rows[0];
}

// Версия настройки растёт только через условие в SQL: триггер
// archive_setting_version сохраняет предыдущее значение в историю.
export async function updateSettingValue(executor, { key, value, updatedBy }) {
  const { rows } = await run(
    executor,
    `UPDATE settings
        SET value = $2, version = version + 1, updated_by = $3
      WHERE key = $1
      RETURNING *`,
    [key, value, updatedBy],
  );
  return rows[0];
}
