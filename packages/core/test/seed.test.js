import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { createTestPool, resetAndMigrate } from './helpers/db.js';
import {
  SEED_SETTING_KEY,
  WORKSHOP_RESOURCE_ID,
  seedWorkshops,
} from '../src/services/seed.js';

const pool = createTestPool();
const catalog = JSON.parse(
  await readFile(new URL('../../../content/workshops.json', import.meta.url), 'utf8'),
);
const NOW = '2026-12-12T10:00:00.000Z';
const CLI = fileURLToPath(new URL('../src/db/cli.js', import.meta.url));
const CATALOG_FILE = fileURLToPath(new URL('../../../content/workshops.json', import.meta.url));

function runCli(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'seed'], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

after(async () => {
  await pool.end();
});

async function counts() {
  const { rows } = await pool.query(
    `SELECT
       (SELECT count(*)::int FROM resources) AS resources,
       (SELECT count(*)::int FROM services) AS services,
       (SELECT count(*)::int FROM service_resources) AS links,
       (SELECT count(*)::int FROM working_hours) AS hours`,
  );
  return rows[0];
}

test('первый seed создаёт ресурс, каталог, часы и версию; второй — no-op', async () => {
  await resetAndMigrate(pool);

  assert.equal(SEED_SETTING_KEY, 'seed.version');
  const first = await seedWorkshops(pool, { catalog, checksum: 'catalog-1', now: NOW });

  assert.equal(first.resource.id, WORKSHOP_RESOURCE_ID);
  assert.equal(first.resource.created, true);
  assert.equal(first.services.created.length, catalog.workshops.length + 2);
  assert.deepEqual(first.services.differences, []);
  assert.equal(first.workingHours.created, 7);
  assert.equal(first.seedVersion.created, true);
  assert.equal(first.seedVersion.version, 1);

  assert.deepEqual(await counts(), {
    resources: 1,
    services: catalog.workshops.length + 2,
    links: catalog.workshops.length + 2,
    hours: 7,
  });

  const event = await pool.query("SELECT * FROM services WHERE slug = 'event'");
  assert.equal(event.rows[0].kind, 'event');
  assert.equal(event.rows[0].duration_min, 120);
  assert.equal(event.rows[0].requires_address, false);

  const offsite = await pool.query("SELECT * FROM services WHERE slug = 'offsite'");
  assert.equal(offsite.rows[0].kind, 'offsite');
  assert.deepEqual(
    [offsite.rows[0].buffer_before_min, offsite.rows[0].buffer_after_min],
    [60, 60],
  );
  assert.equal(offsite.rows[0].requires_address, true);

  const setting = await pool.query('SELECT * FROM settings WHERE key = $1', [SEED_SETTING_KEY]);
  assert.equal(setting.rows[0].version, 1);
  assert.equal(setting.rows[0].value.checksum, 'catalog-1');
  assert.equal(setting.rows[0].value.services.workshops, catalog.workshops.length);

  const second = await seedWorkshops(pool, { catalog, checksum: 'catalog-1', now: NOW });

  assert.deepEqual(second.services.created, []);
  assert.deepEqual(second.services.differences, []);
  assert.equal(second.workingHours.created, 0);
  assert.equal(second.seedVersion.updated, false);
  assert.equal(second.resource.created, false);
  assert.deepEqual(await counts(), {
    resources: 1,
    services: catalog.workshops.length + 2,
    links: catalog.workshops.length + 2,
    hours: 7,
  });

  const unchanged = await pool.query('SELECT version FROM settings WHERE key = $1', [
    SEED_SETTING_KEY,
  ]);
  assert.equal(unchanged.rows[0].version, 1, 'no-op не поднимает версию настройки');
  const history = await pool.query('SELECT count(*)::int AS n FROM settings_versions WHERE key = $1', [
    SEED_SETTING_KEY,
  ]);
  assert.equal(history.rows[0].n, 0, 'no-op не пишет историю настройки');

  const sourceChanged = await seedWorkshops(pool, {
    catalog,
    checksum: 'catalog-1',
    source: 'other/workshops.json',
    now: NOW,
  });
  assert.equal(sourceChanged.seedVersion.updated, true);
  const updated = await pool.query('SELECT value FROM settings WHERE key = $1', [SEED_SETTING_KEY]);
  assert.equal(updated.rows[0].value.source, 'other/workshops.json');
});

// Независимая от buildCatalogServices таблица: сверяем БД с сырым JSON, чтобы
// ошибка разбора каталога не повторилась одинаково в сиде и в ожиданиях.
const DURATION_MINUTES = {
  '1 час': 60,
  '1,5 часа': 90,
  '2 часа': 120,
  '2,5 часа': 150,
  '1–1,5 часа': 90,
  '1,5–2 часа': 120,
  '2–2,5 часа': 150,
};

const RESERVED_SERVICES = {
  event: {
    title: 'Мероприятие',
    kind: 'event',
    durationMin: 120,
    capacityMin: 1,
    capacityMax: 25,
    bufferBeforeMin: 0,
    bufferAfterMin: 0,
    price: 0,
    requiresAddress: false,
  },
  offsite: {
    title: 'Выездной мастер-класс',
    kind: 'offsite',
    durationMin: 120,
    capacityMin: 1,
    capacityMax: 25,
    bufferBeforeMin: 60,
    bufferAfterMin: 60,
    price: 0,
    requiresAddress: true,
  },
};

test('seed на чистой БД: каждая услуга каталога совпадает с сырым JSON', async () => {
  await resetAndMigrate(pool);
  await seedWorkshops(pool, { catalog, checksum: 'catalog-1', now: NOW });

  const expected = new Map();
  for (const workshop of catalog.workshops) {
    const durationMin = DURATION_MINUTES[workshop.duration];
    assert.ok(durationMin, `нет эталона длительности для «${workshop.duration}»`);
    expected.set(workshop.slug, {
      title: workshop.title,
      kind: 'workshop',
      durationMin,
      capacityMin: 1,
      capacityMax: 25,
      bufferBeforeMin: 30,
      bufferAfterMin: 30,
      price: workshop.price_max ?? workshop.price,
      requiresAddress: false,
    });
  }
  for (const [slug, service] of Object.entries(RESERVED_SERVICES)) {
    expected.set(slug, service);
  }

  const { rows } = await pool.query('SELECT * FROM services ORDER BY slug');
  assert.equal(rows.length, catalog.workshops.length + 2);
  assert.equal(rows.length, expected.size);

  for (const row of rows) {
    const service = expected.get(row.slug);
    assert.ok(service, `лишняя услуга ${row.slug}`);
    assert.deepEqual(
      {
        title: row.title,
        kind: row.kind,
        durationMin: row.duration_min,
        capacityMin: row.capacity_min,
        capacityMax: row.capacity_max,
        bufferBeforeMin: row.buffer_before_min,
        bufferAfterMin: row.buffer_after_min,
        price: Number(row.price),
        requiresAddress: row.requires_address,
        active: row.active,
      },
      { ...service, active: true },
      row.slug,
    );
  }
});

test('повторный seed не перезаписывает правки владельца и сообщает расхождения', async () => {
  await resetAndMigrate(pool);
  await seedWorkshops(pool, { catalog, checksum: 'catalog-1', now: NOW });

  const slug = catalog.workshops[0].slug;
  await pool.query(
    `UPDATE services
        SET title = 'Название владельца', duration_min = 90,
            price = 999, active = false
      WHERE slug = $1`,
    [slug],
  );
  await pool.query("UPDATE resources SET name = 'Зал' WHERE id = $1", [WORKSHOP_RESOURCE_ID]);
  await pool.query(
    "UPDATE working_hours SET closes_at = '19:00' WHERE resource_id = $1 AND day_of_week = 1",
    [WORKSHOP_RESOURCE_ID],
  );

  const report = await seedWorkshops(pool, { catalog, checksum: 'catalog-1', now: NOW });

  assert.equal(report.resource.nameChanged, true);
  assert.equal(report.workingHours.created, 0);
  assert.deepEqual(report.services.created, []);

  const fields = report.services.differences
    .filter((difference) => difference.slug === slug)
    .map((difference) => difference.field)
    .sort();
  assert.deepEqual(fields, ['durationMin', 'price', 'title']);

  const { rows } = await pool.query(
    'SELECT title, duration_min, price, active FROM services WHERE slug = $1',
    [slug],
  );
  assert.deepEqual(rows[0], {
    title: 'Название владельца',
    duration_min: 90,
    price: '999.00',
    active: false,
  });

  const hours = await pool.query(
    "SELECT closes_at FROM working_hours WHERE resource_id = $1 AND day_of_week = 1",
    [WORKSHOP_RESOURCE_ID],
  );
  assert.equal(hours.rows[0].closes_at, '19:00:00');

  const resource = await pool.query('SELECT name FROM resources WHERE id = $1', [
    WORKSHOP_RESOURCE_ID,
  ]);
  assert.equal(resource.rows[0].name, 'Зал');
});

test('изменение каталога добавляет только новые услуги и версионирует сид', async () => {
  await resetAndMigrate(pool);
  await seedWorkshops(pool, { catalog, checksum: 'catalog-1', now: NOW });

  const extended = structuredClone(catalog);
  extended.workshops.push({
    slug: 'novaya-usluga',
    title: 'Новая услуга',
    duration: '1 час',
    price: 1000,
  });

  const added = await seedWorkshops(pool, { catalog: extended, checksum: 'catalog-2', now: NOW });

  assert.deepEqual(added.services.created, ['novaya-usluga']);
  assert.equal(added.seedVersion.updated, true);
  assert.equal(added.seedVersion.version, 2);

  const setting = await pool.query('SELECT * FROM settings WHERE key = $1', [SEED_SETTING_KEY]);
  assert.equal(setting.rows[0].version, 2);
  assert.equal(setting.rows[0].value.checksum, 'catalog-2');

  const history = await pool.query(
    'SELECT version, value FROM settings_versions WHERE key = $1',
    [SEED_SETTING_KEY],
  );
  assert.equal(history.rowCount, 1);
  assert.equal(history.rows[0].version, 1);
  assert.equal(history.rows[0].value.checksum, 'catalog-1');

  const removed = structuredClone(catalog);
  removed.workshops.splice(0, 1);
  const shrink = await seedWorkshops(pool, { catalog: removed, checksum: 'catalog-3', now: NOW });

  assert.deepEqual(shrink.services.created, []);
  const stillThere = await pool.query('SELECT 1 FROM services WHERE slug = $1', [
    catalog.workshops[0].slug,
  ]);
  assert.equal(stillThere.rowCount, 1, 'seed не удаляет услуги из каталога');
});

test('каждая услуга связана с «Мастерской», повтор не плодит связи', async () => {
  await resetAndMigrate(pool);
  await seedWorkshops(pool, { catalog, checksum: 'catalog-1', now: NOW });
  await seedWorkshops(pool, { catalog, checksum: 'catalog-1', now: NOW });

  const missing = await pool.query(
    `SELECT s.slug
       FROM services s
       LEFT JOIN service_resources sr ON sr.service_id = s.id
      WHERE sr.service_id IS NULL`,
  );
  assert.deepEqual(missing.rows, []);

  const links = await pool.query(
    'SELECT count(*)::int AS n FROM service_resources WHERE resource_id = $1',
    [WORKSHOP_RESOURCE_ID],
  );
  assert.equal(links.rows[0].n, catalog.workshops.length + 2);
});

test('CLI db:seed читает WORKSHOPS_FILE и завершается с кодом 0', async () => {
  await resetAndMigrate(pool);

  const result = await runCli({
    DATABASE_URL: process.env.TEST_DATABASE_URL,
    WORKSHOPS_FILE: CATALOG_FILE,
  });

  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stdout,
    new RegExp(`db\\.seed: создано услуг ${catalog.workshops.length + 2}`),
  );
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM services');
  assert.equal(rows[0].n, catalog.workshops.length + 2);
});

test('CLI db:seed на отсутствующем файле завершается с кодом 1', async () => {
  const result = await runCli({
    DATABASE_URL: process.env.TEST_DATABASE_URL,
    WORKSHOPS_FILE: '/nonexistent/workshops.json',
  });

  assert.equal(result.code, 1);
  assert.match(result.stderr, /не удалось прочитать/);
});
