// Идемпотентный сид стартового каталога услуг (US-01/T-04).
//
// Источник истины — `content/workshops.json`. Сид создаёт отсутствующие
// сущности и никогда не перезаписывает поля, которые мог изменить владелец:
// расхождения возвращаются в отчёте, решение принимает человек. Удаление
// услуги из JSON не удаляет её из БД.
import { buildCatalogServices } from '../domain/workshop-catalog.js';
import {
  insertSetting,
  loadResource,
  loadSetting,
  loadWorkingHours,
  updateSettingVersioned,
} from '../db/rules.js';
import {
  insertResource,
  insertService,
  insertWorkingHours,
  linkServiceToResource,
  loadServicesBySlugs,
} from '../db/seed.js';
import { withTransaction } from '../db/pool.js';
import { mapService } from '../db/mappers.js';

// Ресурс в схеме не имеет slug, поэтому стабильный ключ — фиксированный UUID.
export const WORKSHOP_RESOURCE_ID = '00000000-0000-4000-8000-000000000001';
export const WORKSHOP_RESOURCE_NAME = 'Мастерская';

// `settings_key_format` запрещает `_`, поэтому ключ через точку.
export const SEED_SETTING_KEY = 'seed.version';
export const SEED_SOURCE = 'content/workshops.json';

const SEED_FORMAT = 1;
const WORKING_DAYS = Object.freeze([1, 2, 3, 4, 5, 6, 7]);
const WORKING_HOURS_OPENS_AT = '11:00';
const WORKING_HOURS_CLOSES_AT = '18:00';

function normalizeNow(now) {
  if (now === undefined || now === null) return new Date().toISOString();
  const date = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(date.getTime())) {
    throw new TypeError('seedWorkshops: now должен быть Date или ISO-датой.');
  }
  return date.toISOString();
}

// Сравнение только правил, которыми владелец управляет в US-13. `active` и
// `archived_at` — жизненный цикл услуги: сид их не трогает и не считает
// расхождением.
function serviceDifferences(current, expected) {
  const actualPrice = Number(current.price);
  const fields = [
    ['title', current.title, expected.title],
    ['kind', current.kind, expected.kind],
    ['durationMin', current.durationMin, expected.durationMin],
    ['capacityMin', current.capacityMin, expected.capacityMin],
    ['capacityMax', current.capacityMax, expected.capacityMax],
    ['bufferBeforeMin', current.bufferBeforeMin, expected.bufferBeforeMin],
    ['bufferAfterMin', current.bufferAfterMin, expected.bufferAfterMin],
    ['price', actualPrice, expected.price],
    ['requiresAddress', current.requiresAddress, expected.requiresAddress],
  ];

  return fields
    .filter(([, actual, wanted]) => actual !== wanted)
    .map(([field, actual, wanted]) => ({
      slug: current.slug,
      field,
      expected: wanted,
      actual,
    }));
}

export async function seedWorkshops(
  pool,
  { catalog, checksum, now, source = SEED_SOURCE } = {},
) {
  if (!pool || typeof pool.query !== 'function') {
    throw new TypeError('seedWorkshops: нужен пул PostgreSQL.');
  }
  if (typeof checksum !== 'string' || checksum.trim() === '') {
    throw new TypeError('seedWorkshops: checksum источника обязателен.');
  }

  // Валидируем весь каталог до транзакции: битый JSON не должен оставить
  // наполовину засеянную БД.
  const services = buildCatalogServices(catalog);
  const appliedAt = normalizeNow(now);

  return withTransaction(pool, async (client) => {
    let resource = await loadResource(client, WORKSHOP_RESOURCE_ID);
    let resourceCreated = false;
    let nameChanged = false;

    if (!resource) {
      resource = await insertResource(client, {
        id: WORKSHOP_RESOURCE_ID,
        name: WORKSHOP_RESOURCE_NAME,
      });
      resourceCreated = true;
    } else {
      nameChanged = resource.name !== WORKSHOP_RESOURCE_NAME;
    }

    const existingHours = await loadWorkingHours(client, resource.id);
    const workingHoursCreated = existingHours.length === 0
      ? await insertWorkingHours(
          client,
          resource.id,
          WORKING_DAYS,
          WORKING_HOURS_OPENS_AT,
          WORKING_HOURS_CLOSES_AT,
        )
      : 0;

    const existing = await loadServicesBySlugs(client, services.map((service) => service.slug));
    const bySlug = new Map(existing.map((row) => [row.slug, mapService(row)]));

    const created = [];
    const differences = [];
    for (const service of services) {
      const current = bySlug.get(service.slug);
      if (!current) {
        const row = await insertService(client, service);
        await linkServiceToResource(client, row.id, resource.id);
        created.push(service.slug);
        continue;
      }

      // Связь — структурный инвариант, а не поле владельца: восстанавливаем.
      await linkServiceToResource(client, current.id, resource.id);
      differences.push(...serviceDifferences(current, service));
    }

    const value = {
      format: SEED_FORMAT,
      source,
      checksum,
      services: {
        workshops: catalog.workshops.length,
        event: 1,
        offsite: 1,
      },
      appliedAt,
    };

    const existingSetting = await loadSetting(client, SEED_SETTING_KEY);
    const unchanged = existingSetting?.value?.checksum === checksum
      && existingSetting?.value?.source === source;
    let seedVersion;
    if (!existingSetting) {
      const row = await insertSetting(client, {
        key: SEED_SETTING_KEY,
        value,
        updatedBy: 'seed',
      });
      seedVersion = { key: SEED_SETTING_KEY, version: row.version, created: true, updated: false };
    } else if (unchanged) {
      seedVersion = {
        key: SEED_SETTING_KEY,
        version: existingSetting.version,
        created: false,
        updated: false,
      };
    } else {
      const row = await updateSettingVersioned(client, {
        key: SEED_SETTING_KEY,
        value,
        updatedBy: 'seed',
        expectedVersion: existingSetting.version,
      });
      if (!row) {
        throw new Error('seedWorkshops: версия seed.version изменилась во время сида.');
      }
      seedVersion = { key: SEED_SETTING_KEY, version: row.version, created: false, updated: true };
    }

    return {
      resource: { id: resource.id, created: resourceCreated, nameChanged },
      services: { created, differences },
      workingHours: { created: workingHoursCreated, existing: existingHours.length },
      seedVersion,
    };
  });
}
