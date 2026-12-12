// Integration-проверки сервиса правил (US-01/T-05): снимок для US-03,
// версия и аудит, откат, архивация, часы, блокировки, настройки и диагностика.
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { appendAudit } from '../src/db/audit.js';
import { withTransaction } from '../src/db/pool.js';
import {
  RULES_ERROR,
  archiveService,
  addCalendarBlock,
  getBookingRules,
  getServiceStartDiagnostics,
  removeCalendarBlock,
  setWorkingHours,
  updateService,
  updateSetting,
} from '../src/services/rules.js';
import { seedWorkshops, WORKSHOP_RESOURCE_ID } from '../src/services/seed.js';
import { ACTIVE_CONSENT_VERSION } from './helpers/consent.js';
import { createTestPool, resetAndMigrate } from './helpers/db.js';

const pool = createTestPool();
const catalog = JSON.parse(
  await readFile(new URL('../../../content/workshops.json', import.meta.url), 'utf8'),
);
const NOW = new Date('2026-12-12T10:00:00Z');
const DATE = '2026-12-15';
const OWNER = { actor: 'owner-1', role: 'owner' };

after(async () => {
  await pool.end();
});

async function prepare() {
  await resetAndMigrate(pool);
  await seedWorkshops(pool, {
    catalog,
    checksum: 'catalog-1',
    now: NOW.toISOString(),
  });
}

async function serviceBySlug(slug = catalog.workshops[0].slug) {
  const { rows } = await pool.query('SELECT * FROM services WHERE slug = $1', [slug]);
  return rows[0];
}

async function auditEvents(entityId) {
  const { rows } = await pool.query(
    'SELECT * FROM audit_events WHERE entity_id = $1 ORDER BY id',
    [entityId],
  );
  return rows;
}

async function insertConfirmedRequest(serviceId, desiredStartAt) {
  const { rows } = await pool.query(
    `INSERT INTO requests
       (source, form_type, status, client_name, contact_type, contact_value,
        payload, consent_version, service_id, desired_start_at, people)
     VALUES ('admin', 'booking', 'confirmed', 'Тест', 'phone', '+7 (900) 000-00-00',
             '{}'::jsonb, $1, $2, $3::timestamptz, 1)
     RETURNING *`,
    [ACTIVE_CONSENT_VERSION, serviceId, desiredStartAt],
  );
  return rows[0];
}

// Пул, который падает на указанном запросе: проверяем откат транзакции без
// тестовых хуков в production-коде.
function poolFailingAt(marker) {
  return {
    async connect() {
      const client = await pool.connect();
      return {
        release: () => client.release(),
        query(text, params) {
          if (typeof text === 'string' && text.includes(marker)) {
            const error = new Error('Connection terminated unexpectedly');
            error.code = '08006';
            return Promise.reject(error);
          }
          return client.query(text, params);
        },
      };
    },
  };
}

test('getBookingRules отдаёт снимок услуг, часов, блокировок и настроек', async () => {
  await prepare();

  const rules = await getBookingRules(WORKSHOP_RESOURCE_ID, DATE, { pool });

  assert.equal(rules.date, DATE);
  assert.equal(rules.weekday, 2);
  assert.equal(rules.resource.id, WORKSHOP_RESOURCE_ID);
  assert.equal(rules.resource.name, 'Мастерская');
  assert.equal(rules.day.startsAt, '2026-12-14T20:00:00.000Z');
  assert.equal(rules.day.endsAt, '2026-12-15T20:00:00.000Z');
  assert.equal(rules.services.length, catalog.workshops.length + 2);
  assert.equal(rules.workingHours.length, 7);
  assert.equal(rules.workingHours[0].opensAt, '11:00');
  assert.equal(rules.workingHours[0].closesAt, '18:00');
  assert.ok(
    rules.services.every((service) =>
      service.resourceIds.includes(WORKSHOP_RESOURCE_ID),
    ),
  );
  assert.ok(rules.settings.some((setting) => setting.key === 'seed.version'));
  assert.deepEqual(rules.blocks, []);

  await assert.rejects(
    getBookingRules(WORKSHOP_RESOURCE_ID, '2026-02-30', { pool }),
    (error) => error.code === RULES_ERROR.DATE_INVALID && error.status === 422,
  );
  await assert.rejects(
    getBookingRules('not-a-uuid', DATE, { pool }),
    (error) => error.code === RULES_ERROR.INVALID_ID && error.status === 422,
  );
  await assert.rejects(
    getBookingRules('00000000-0000-4000-8000-000000000099', DATE, { pool }),
    (error) => error.code === RULES_ERROR.RESOURCE_NOT_FOUND && error.status === 404,
  );
});

test('updateService: версия, аудит, no-op и конфликт устаревшей версии', async () => {
  await prepare();
  const service = await serviceBySlug();

  const result = await updateService(
    service.id,
    { durationMin: 90, bufferBeforeMin: 15, price: 1234.5 },
    { pool, ...OWNER, expectedVersion: service.version },
  );

  assert.equal(result.changed, true);
  assert.equal(result.service.durationMin, 90);
  assert.equal(result.service.bufferBeforeMin, 15);
  assert.equal(result.service.price, '1234.50');
  assert.equal(result.service.version, service.version + 1);

  const audit = await auditEvents(service.id);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, 'service.update');
  assert.equal(audit[0].actor, 'owner-1');
  assert.equal(audit[0].source, 'admin_ui');
  assert.equal(audit[0].before.durationMin, service.duration_min);
  assert.equal(audit[0].after.durationMin, 90);
  assert.deepEqual(audit[0].after.resourceIds, [WORKSHOP_RESOURCE_ID]);

  const noop = await updateService(
    service.id,
    { durationMin: 90, bufferBeforeMin: 15, price: 1234.5 },
    { pool, ...OWNER, expectedVersion: result.service.version },
  );
  assert.equal(noop.changed, false);
  assert.equal(noop.service.version, result.service.version);
  assert.equal((await auditEvents(service.id)).length, 1, 'no-op не пишет аудит');

  await assert.rejects(
    updateService(
      service.id,
      { durationMin: 60 },
      { pool, ...OWNER, expectedVersion: service.version },
    ),
    (error) =>
      error.code === RULES_ERROR.VERSION_CONFLICT && error.status === 409,
  );
  assert.equal((await serviceBySlug()).duration_min, 90);
  assert.equal((await auditEvents(service.id)).length, 1);

  await assert.rejects(
    updateService(
      service.id,
      { durationMin: 0 },
      { pool, ...OWNER, expectedVersion: result.service.version },
    ),
    (error) =>
      error.code === RULES_ERROR.SERVICE_DURATION_INVALID && error.status === 422,
  );
  assert.equal((await serviceBySlug()).duration_min, 90);
  assert.equal((await auditEvents(service.id)).length, 1);

  await assert.rejects(
    updateService(
      service.id,
      { durationMin: 60 },
      { pool, actor: 'admin-1', role: 'admin', expectedVersion: result.service.version },
    ),
    (error) => error.code === RULES_ERROR.ROLE_FORBIDDEN && error.status === 403,
  );
});

test('updateService: ресурсы услуги заменяются только валидным списком', async () => {
  await prepare();
  const service = await serviceBySlug();
  const { rows } = await pool.query(
    "INSERT INTO resources (name) VALUES ('Второй зал') RETURNING *",
  );
  const secondResource = rows[0];

  const linked = await updateService(
    service.id,
    { resourceIds: [WORKSHOP_RESOURCE_ID, secondResource.id] },
    { pool, ...OWNER, expectedVersion: service.version },
  );

  assert.deepEqual(linked.service.resourceIds, [
    WORKSHOP_RESOURCE_ID,
    secondResource.id,
  ]);
  const links = await pool.query(
    'SELECT resource_id FROM service_resources WHERE service_id = $1 ORDER BY resource_id',
    [service.id],
  );
  assert.deepEqual(
    links.rows.map((row) => row.resource_id),
    [WORKSHOP_RESOURCE_ID, secondResource.id],
  );

  await assert.rejects(
    updateService(
      service.id,
      { resourceIds: [] },
      { pool, ...OWNER, expectedVersion: linked.service.version },
    ),
    (error) =>
      error.code === RULES_ERROR.SERVICE_RESOURCE_REQUIRED && error.status === 422,
  );
  await assert.rejects(
    updateService(
      service.id,
      { resourceIds: ['00000000-0000-4000-8000-000000000099'] },
      { pool, ...OWNER, expectedVersion: linked.service.version },
    ),
    (error) =>
      error.code === RULES_ERROR.SERVICE_RESOURCE_NOT_FOUND && error.status === 422,
  );

  const linksAfter = await pool.query(
    'SELECT count(*)::int AS n FROM service_resources WHERE service_id = $1',
    [service.id],
  );
  assert.equal(linksAfter.rows[0].n, 2, 'неудачные попытки не меняют связи');
});

test('updateService откатывает изменение и аудит вместе', async () => {
  await prepare();
  const service = await serviceBySlug();

  const failing = poolFailingAt('INSERT INTO audit_events');
  await assert.rejects(
    updateService(
      service.id,
      { durationMin: 60 },
      { pool: failing, ...OWNER, expectedVersion: service.version },
    ),
    /База данных недоступна/,
  );

  const unchanged = await serviceBySlug();
  assert.equal(unchanged.duration_min, service.duration_min);
  assert.equal(unchanged.version, service.version);
  assert.equal((await auditEvents(service.id)).length, 0);
});

test('updateService: конкурентные изменения с одной версией — один успех, второй 409', async () => {
  await prepare();
  const service = await serviceBySlug();
  const secondPool = createTestPool();

  try {
    const results = await Promise.allSettled([
      updateService(
        service.id,
        { durationMin: 60 },
        { pool, ...OWNER, expectedVersion: service.version },
      ),
      updateService(
        service.id,
        { durationMin: 45 },
        { pool: secondPool, ...OWNER, expectedVersion: service.version },
      ),
    ]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, RULES_ERROR.VERSION_CONFLICT);
    assert.equal(rejected[0].reason.status, 409);

    const current = await serviceBySlug();
    assert.equal(current.version, service.version + 1);
    assert.ok([60, 45].includes(current.duration_min));
    assert.equal((await auditEvents(service.id)).length, 1);
  } finally {
    await secondPool.end();
  }
});

test('updateService: верхние границы лимитов принимаются, выше — 422', async () => {
  await prepare();
  const service = await serviceBySlug();

  const atLimit = await updateService(
    service.id,
    {
      durationMin: 1440,
      bufferBeforeMin: 1440,
      bufferAfterMin: 1440,
      capacityMin: 1,
      capacityMax: 1000,
    },
    { pool, ...OWNER, expectedVersion: service.version },
  );
  assert.equal(atLimit.changed, true);
  assert.deepEqual(
    [
      atLimit.service.durationMin,
      atLimit.service.bufferBeforeMin,
      atLimit.service.bufferAfterMin,
      atLimit.service.capacityMin,
      atLimit.service.capacityMax,
    ],
    [1440, 1440, 1440, 1, 1000],
  );

  for (const [patch, code] of [
    [{ durationMin: 1441 }, RULES_ERROR.SERVICE_DURATION_INVALID],
    [{ bufferBeforeMin: 1441 }, RULES_ERROR.SERVICE_BUFFERS_INVALID],
    [{ bufferAfterMin: 1441 }, RULES_ERROR.SERVICE_BUFFERS_INVALID],
    [{ capacityMin: 1001 }, RULES_ERROR.SERVICE_CAPACITY_INVALID],
    [{ capacityMax: 1001 }, RULES_ERROR.SERVICE_CAPACITY_INVALID],
  ]) {
    await assert.rejects(
      updateService(service.id, patch, {
        pool,
        ...OWNER,
        expectedVersion: atLimit.service.version,
      }),
      (error) => error.status === 422 && error.code === code,
      JSON.stringify(patch),
    );
  }

  const current = await serviceBySlug();
  assert.equal(current.version, atLimit.service.version, 'отказы не поднимают версию');
  assert.equal((await auditEvents(service.id)).length, 1);
});

test('изменение правил не меняет подтверждённую заявку', async () => {
  await prepare();
  const service = await serviceBySlug();
  const before = await insertConfirmedRequest(service.id, '2026-12-20T10:00:00Z');

  await updateService(
    service.id,
    { durationMin: 30, bufferBeforeMin: 0, bufferAfterMin: 0, capacityMax: 3 },
    { pool, ...OWNER, expectedVersion: service.version },
  );

  const { rows } = await pool.query('SELECT * FROM requests WHERE id = $1', [before.id]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'confirmed');
  assert.equal(rows[0].people, before.people);
  assert.equal(
    rows[0].desired_start_at.toISOString(),
    before.desired_start_at.toISOString(),
    'время подтверждённой заявки не меняется вместе с правилами услуги',
  );
});

test('archiveService: confirm, будущие ангажементы и запрет для admin', async () => {
  await prepare();
  const service = await serviceBySlug();
  await insertConfirmedRequest(service.id, '2026-12-20T10:00:00Z');

  await assert.rejects(
    archiveService(service.id, { pool, ...OWNER, expectedVersion: service.version }),
    (error) =>
      error.code === RULES_ERROR.CONFIRM_REQUIRED && error.status === 422,
  );

  const archived = await archiveService(service.id, {
    pool,
    ...OWNER,
    expectedVersion: service.version,
    confirm: true,
    now: NOW,
  });

  assert.equal(archived.changed, true);
  assert.equal(archived.service.active, false);
  assert.ok(archived.service.archivedAt);
  assert.equal(archived.service.version, service.version + 1);
  assert.equal(archived.futureCommitments, 1);

  const requests = await pool.query(
    'SELECT count(*)::int AS n FROM requests WHERE service_id = $1',
    [service.id],
  );
  assert.equal(requests.rows[0].n, 1, 'будущая заявка сохраняется');

  const audit = await auditEvents(service.id);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, 'service.archive');
  assert.equal(audit[0].after.active, false);

  const again = await archiveService(service.id, {
    pool,
    ...OWNER,
    expectedVersion: archived.service.version,
    confirm: true,
    now: NOW,
  });
  assert.equal(again.changed, false);
  assert.equal((await auditEvents(service.id)).length, 1);

  await assert.rejects(
    archiveService(service.id, {
      pool,
      actor: 'admin-1',
      role: 'admin',
      expectedVersion: archived.service.version,
      confirm: true,
    }),
    (error) => error.code === RULES_ERROR.ROLE_FORBIDDEN,
  );
});

test('setWorkingHours: замена окон, no-op, пересечение и аудит', async () => {
  await prepare();

  const result = await setWorkingHours(
    WORKSHOP_RESOURCE_ID,
    [{ dayOfWeek: 1, opensAt: '12:00', closesAt: '19:00' }],
    { pool, ...OWNER },
  );

  assert.equal(result.changed, true);
  assert.equal(result.removed, 7);
  assert.equal(result.added, 1);
  assert.equal(result.windows.length, 1);
  assert.equal(result.windows[0].dayOfWeek, 1);
  assert.equal(result.windows[0].opensAt, '12:00');
  assert.equal(result.windows[0].closesAt, '19:00');

  const hours = await pool.query(
    'SELECT * FROM working_hours WHERE resource_id = $1',
    [WORKSHOP_RESOURCE_ID],
  );
  assert.equal(hours.rowCount, 1);

  const auditCount = (await pool.query('SELECT count(*)::int AS n FROM audit_events')).rows[0].n;
  assert.equal(auditCount, 8);

  const noop = await setWorkingHours(
    WORKSHOP_RESOURCE_ID,
    [{ dayOfWeek: 1, opensAt: '12:00', closesAt: '19:00' }],
    { pool, ...OWNER },
  );
  assert.equal(noop.changed, false);
  assert.equal(noop.removed, 0);
  assert.equal(noop.added, 0);
  assert.equal(
    (await pool.query('SELECT count(*)::int AS n FROM audit_events')).rows[0].n,
    8,
  );

  await assert.rejects(
    setWorkingHours(
      WORKSHOP_RESOURCE_ID,
      [
        { dayOfWeek: 1, opensAt: '11:00', closesAt: '18:00' },
        { dayOfWeek: 1, opensAt: '17:30', closesAt: '19:00' },
      ],
      { pool, ...OWNER },
    ),
    (error) =>
      error.code === RULES_ERROR.WORKING_HOURS_OVERLAP && error.status === 422,
  );
  const unchanged = await pool.query(
    'SELECT count(*)::int AS n FROM working_hours WHERE resource_id = $1',
    [WORKSHOP_RESOURCE_ID],
  );
  assert.equal(unchanged.rows[0].n, 1);
  assert.equal(
    (await pool.query('SELECT count(*)::int AS n FROM audit_events')).rows[0].n,
    8,
  );

  await assert.rejects(
    setWorkingHours(WORKSHOP_RESOURCE_ID, [], {
      pool,
      actor: 'admin-1',
      role: 'admin',
    }),
    (error) => error.code === RULES_ERROR.ROLE_FORBIDDEN && error.status === 403,
  );

  const cleared = await setWorkingHours(WORKSHOP_RESOURCE_ID, [], { pool, ...OWNER });
  assert.equal(cleared.changed, true);
  assert.equal(cleared.windows.length, 0);
  assert.equal(cleared.removed, 1);
});

test('setWorkingHours: примыкающие окна одного дня допустимы', async () => {
  await prepare();

  const result = await setWorkingHours(
    WORKSHOP_RESOURCE_ID,
    [
      { dayOfWeek: 1, opensAt: '11:00', closesAt: '18:00' },
      { dayOfWeek: 1, opensAt: '18:00', closesAt: '19:00' },
    ],
    { pool, ...OWNER },
  );

  assert.equal(result.changed, true);
  assert.deepEqual(
    result.windows.map((window) => [window.opensAt, window.closesAt]),
    [['11:00', '18:00'], ['18:00', '19:00']],
  );

  const rules = await getBookingRules(WORKSHOP_RESOURCE_ID, '2026-12-14', { pool });
  assert.deepEqual(
    rules.workingHours.map((window) => [window.opensAt, window.closesAt]),
    [['11:00', '18:00'], ['18:00', '19:00']],
  );
});

test('календарная блокировка: добавление, снимок, удаление и аудит без note', async () => {
  await prepare();

  const added = await addCalendarBlock(
    WORKSHOP_RESOURCE_ID,
    {
      startsAt: '2026-12-15T09:00:00Z',
      endsAt: '2026-12-15T12:00:00Z',
      kind: 'vacation',
      note: 'отпуск, звонить +7 900 000-00-00',
    },
    { pool, ...OWNER },
  );

  assert.equal(added.created, true);
  assert.equal(added.block.kind, 'vacation');
  assert.equal(added.block.resourceId, WORKSHOP_RESOURCE_ID);

  const rules = await getBookingRules(WORKSHOP_RESOURCE_ID, DATE, { pool });
  assert.equal(rules.blocks.length, 1);
  assert.equal(rules.blocks[0].id, added.block.id);
  assert.equal(rules.blocks[0].note, undefined, 'снимок доступности не отдаёт заметку');
  assert.equal(rules.blocks[0].createdBy, undefined, 'снимок не отдаёт автора блокировки');
  assert.ok(!JSON.stringify(rules.blocks).includes('900'));

  const audit = await auditEvents(added.block.id);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, 'calendar_block.add');
  assert.equal(audit[0].after.note, undefined);
  assert.ok(!JSON.stringify(audit[0].after).includes('900'));

  await assert.rejects(
    addCalendarBlock(
      WORKSHOP_RESOURCE_ID,
      {
        startsAt: '2026-12-16T09:00:00Z',
        endsAt: '2026-12-16T12:00:00Z',
        kind: 'repair',
      },
      { pool, actor: 'admin-1', role: 'admin' },
    ),
    (error) => error.code === RULES_ERROR.ROLE_FORBIDDEN,
  );
  await assert.rejects(
    removeCalendarBlock(added.block.id, {
      pool,
      actor: 'admin-1',
      role: 'admin',
    }),
    (error) => error.code === RULES_ERROR.ROLE_FORBIDDEN,
  );

  const removed = await removeCalendarBlock(added.block.id, { pool, ...OWNER });
  assert.equal(removed.removed, true);
  assert.equal(removed.block.id, added.block.id);

  const after = await getBookingRules(WORKSHOP_RESOURCE_ID, DATE, { pool });
  assert.deepEqual(after.blocks, []);
  const removeAudit = await auditEvents(added.block.id);
  assert.equal(removeAudit.length, 2);
  assert.equal(removeAudit[1].action, 'calendar_block.remove');

  await assert.rejects(
    removeCalendarBlock(added.block.id, { pool, ...OWNER }),
    (error) =>
      error.code === RULES_ERROR.CALENDAR_BLOCK_NOT_FOUND && error.status === 404,
  );

  await assert.rejects(
    addCalendarBlock(
      WORKSHOP_RESOURCE_ID,
      {
        startsAt: '2026-12-15T12:00:00Z',
        endsAt: '2026-12-15T12:00:00Z',
        kind: 'repair',
      },
      { pool, ...OWNER },
    ),
    (error) =>
      error.code === RULES_ERROR.CALENDAR_BLOCK_INTERVAL_INVALID && error.status === 422,
  );
  assert.equal(
    (await pool.query('SELECT count(*)::int AS n FROM audit_events')).rows[0].n,
    2,
  );
});

test('updateSetting: версия, история, no-op, конфликт и хеш в аудите', async () => {
  await prepare();

  const value = { opensAt: '11:00', closesAt: '18:00' };
  const created = await updateSetting('booking.window', value, { pool, ...OWNER });
  assert.equal(created.created, true);
  assert.equal(created.changed, true);
  assert.equal(created.setting.version, 1);

  const createAudit = await auditEvents('booking.window');
  assert.equal(createAudit.length, 1);
  assert.equal(createAudit[0].action, 'setting.create');
  assert.match(createAudit[0].after.valueHash, /^[a-f0-9]{64}$/);
  assert.equal(createAudit[0].after.value, undefined);

  const repeatCreate = await updateSetting('booking.window', value, { pool, ...OWNER });
  assert.equal(repeatCreate.changed, false, 'повтор create с тем же значением — no-op');
  assert.equal(repeatCreate.setting.version, 1);
  assert.equal((await auditEvents('booking.window')).length, 1);

  const updated = await updateSetting(
    'booking.window',
    { opensAt: '12:00', closesAt: '19:00' },
    { pool, ...OWNER, expectedVersion: 1 },
  );
  assert.equal(updated.changed, true);
  assert.equal(updated.setting.version, 2);

  const history = await pool.query(
    'SELECT * FROM settings_versions WHERE key = $1 ORDER BY version',
    ['booking.window'],
  );
  assert.equal(history.rowCount, 1);
  assert.equal(history.rows[0].version, 1);
  assert.deepEqual(history.rows[0].value, value);

  await assert.rejects(
    updateSetting('booking.window', { opensAt: '13:00' }, { pool, ...OWNER, expectedVersion: 1 }),
    (error) =>
      error.code === RULES_ERROR.VERSION_CONFLICT && error.status === 409,
  );
  assert.equal(
    (await pool.query("SELECT version FROM settings WHERE key = 'booking.window'")).rows[0]
      .version,
    2,
  );
  assert.equal((await auditEvents('booking.window')).length, 2);

  const noop = await updateSetting(
    'booking.window',
    { opensAt: '12:00', closesAt: '19:00' },
    { pool, ...OWNER, expectedVersion: 2 },
  );
  assert.equal(noop.changed, false);
  assert.equal(noop.setting.version, 2);
  assert.equal((await auditEvents('booking.window')).length, 2);

  await assert.rejects(
    updateSetting('booking.window', { opensAt: '13:00' }, { pool, ...OWNER }),
    (error) => error.code === RULES_ERROR.VERSION_INVALID && error.status === 422,
  );
  await assert.rejects(
    updateSetting('new.setting', { a: 1 }, { pool, ...OWNER, expectedVersion: 1 }),
    (error) => error.code === RULES_ERROR.VERSION_CONFLICT && error.status === 409,
  );
  await assert.rejects(
    updateSetting('Bad Key', { a: 1 }, { pool, ...OWNER }),
    (error) => error.code === RULES_ERROR.SETTING_KEY_INVALID,
  );
  await assert.rejects(
    updateSetting('bad.value', { n: Number.NaN }, { pool, ...OWNER }),
    (error) => error.code === RULES_ERROR.SETTING_VALUE_INVALID,
  );
  await assert.rejects(
    updateSetting('another.setting', { a: 1 }, {
      pool,
      actor: 'admin-1',
      role: 'admin',
    }),
    (error) => error.code === RULES_ERROR.ROLE_FORBIDDEN,
  );

  const races = await Promise.all([
    updateSetting('race.setting', { a: 1 }, { pool, ...OWNER }),
    updateSetting('race.setting', { a: 1 }, { pool, ...OWNER }),
  ]);
  assert.equal(races.filter((result) => result.created).length, 1);
  assert.equal(races.filter((result) => !result.created && !result.changed).length, 1);
  assert.equal((await auditEvents('race.setting')).length, 1);
});

test('appendAudit не принимает сырое value настройки', async () => {
  await prepare();

  await assert.rejects(
    withTransaction(pool, (client) =>
      appendAudit(client, {
        actor: 'owner-1',
        source: 'admin_ui',
        action: 'setting.update',
        entityType: 'setting',
        entityId: 'booking.window',
        after: { key: 'booking.window', value: { opensAt: '11:00' }, version: 1 },
      }),
    ),
    /не разрешено для сущности setting/,
  );
});

test('диагностика находит услуги без стартов по реальным правилам', async () => {
  await prepare();

  const healthy = await getServiceStartDiagnostics(WORKSHOP_RESOURCE_ID, DATE, {
    pool,
    now: '2026-12-13T20:00:00Z',
  });
  assert.deepEqual(healthy.servicesWithoutStarts, []);

  const service = await serviceBySlug();
  await updateService(
    service.id,
    { durationMin: 800 },
    { pool, ...OWNER, expectedVersion: service.version },
  );

  const broken = await getServiceStartDiagnostics(WORKSHOP_RESOURCE_ID, DATE, {
    pool,
    now: '2026-12-13T20:00:00Z',
  });
  const found = broken.servicesWithoutStarts.find((item) => item.slug === service.slug);
  assert.ok(found);
  assert.ok(found.reasons.includes('outside_hours'));

  await setWorkingHours(WORKSHOP_RESOURCE_ID, [], { pool, ...OWNER });
  const closed = await getServiceStartDiagnostics(WORKSHOP_RESOURCE_ID, DATE, {
    pool,
    now: '2026-12-13T20:00:00Z',
  });
  assert.equal(closed.servicesWithoutStarts.length, catalog.workshops.length + 2);
  assert.ok(
    closed.servicesWithoutStarts.every((item) => item.reasons.includes('closed')),
  );
});
