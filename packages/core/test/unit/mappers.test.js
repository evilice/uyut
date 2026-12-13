import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  clockFromDb,
  mapAuditEvent,
  mapBookingBusy,
  mapCalendarBlock,
  mapCalendarBlockAvailability,
  mapResource,
  mapService,
  mapSetting,
  mapSettingVersion,
  mapWorkingHours,
  mapWorkingHoursWindow,
} from '../../src/db/mappers.js';

test('mapService сохраняет версию, флаги и архивацию', () => {
  const archivedAt = new Date('2026-11-30T10:00:00.000Z');
  const created = new Date('2026-11-01T09:00:00.000Z');
  const mapped = mapService({
    id: '11111111-1111-1111-1111-111111111111',
    slug: 'vaza',
    title: 'Объёмная трендовая ваза',
    kind: 'workshop',
    duration_min: 150,
    capacity_min: 1,
    capacity_max: 8,
    buffer_before_min: 30,
    buffer_after_min: 30,
    price: '3500.50',
    requires_address: true,
    active: false,
    archived_at: archivedAt,
    version: 7,
    created_at: created,
    updated_at: created,
  });

  assert.deepEqual(mapped, {
    id: '11111111-1111-1111-1111-111111111111',
    slug: 'vaza',
    title: 'Объёмная трендовая ваза',
    kind: 'workshop',
    durationMin: 150,
    capacityMin: 1,
    capacityMax: 8,
    bufferBeforeMin: 30,
    bufferAfterMin: 30,
    price: '3500.50',
    requiresAddress: true,
    active: false,
    archivedAt: '2026-11-30T10:00:00.000Z',
    version: 7,
    createdAt: '2026-11-01T09:00:00.000Z',
    updatedAt: '2026-11-01T09:00:00.000Z',
  });
});

test('mapResource сохраняет флаг активности', () => {
  const mapped = mapResource({
    id: '22222222-2222-2222-2222-222222222222',
    name: 'Мастерская',
    active: false,
    created_at: null,
    updated_at: null,
  });

  assert.equal(mapped.active, false);
  assert.equal(mapped.name, 'Мастерская');
  assert.equal(mapped.createdAt, null);
  assert.equal(mapped.updatedAt, null);
});

test('mapWorkingHours и mapCalendarBlock не теряют интервалы и флаги', () => {
  const hours = mapWorkingHours({
    id: '33333333-3333-3333-3333-333333333333',
    resource_id: '22222222-2222-2222-2222-222222222222',
    day_of_week: 6,
    opens_at: '11:00:00',
    closes_at: '18:00:00',
    active: false,
    created_at: null,
    updated_at: null,
  });
  assert.equal(hours.dayOfWeek, 6);
  assert.equal(hours.active, false);
  assert.equal(hours.opensAt, '11:00:00');
  assert.equal(hours.closesAt, '18:00:00');

  const block = mapCalendarBlock({
    id: '44444444-4444-4444-4444-444444444444',
    resource_id: '22222222-2222-2222-2222-222222222222',
    starts_at: new Date('2026-12-31T20:00:00.000Z'),
    ends_at: new Date('2027-01-01T20:00:00.000Z'),
    kind: 'day_off',
    note: 'Новый год',
    created_by: 'owner',
    created_at: new Date('2026-12-02T00:00:00.000Z'),
  });
  assert.equal(block.kind, 'day_off');
  assert.equal(block.startsAt, '2026-12-31T20:00:00.000Z');
  assert.equal(block.endsAt, '2027-01-01T20:00:00.000Z');
});

test('clockFromDb и mapWorkingHoursWindow нормализуют время к HH:MM', () => {
  assert.equal(clockFromDb('11:00:00'), '11:00');
  assert.equal(clockFromDb('18:00'), '18:00');
  assert.equal(clockFromDb('не время'), 'не время');

  const window = mapWorkingHoursWindow({
    id: '33333333-3333-3333-3333-333333333333',
    resource_id: '22222222-2222-2222-2222-222222222222',
    day_of_week: 2,
    opens_at: '11:00:00',
    closes_at: '18:00:00',
    active: true,
    created_at: null,
    updated_at: null,
  });
  assert.equal(window.opensAt, '11:00');
  assert.equal(window.closesAt, '18:00');
  assert.equal(window.dayOfWeek, 2);
  assert.equal(window.active, true);
});

test('mapCalendarBlockAvailability отбрасывает заметку и автора', () => {
  const mapped = mapCalendarBlockAvailability({
    id: '44444444-4444-4444-4444-444444444444',
    resource_id: '22222222-2222-2222-2222-222222222222',
    starts_at: new Date('2026-12-15T08:00:00.000Z'),
    ends_at: new Date('2026-12-15T09:00:00.000Z'),
    kind: 'personal',
    note: 'личная заметка',
    created_by: 'owner',
    created_at: new Date('2026-12-02T00:00:00.000Z'),
  });
  assert.deepEqual(mapped, {
    id: '44444444-4444-4444-4444-444444444444',
    resourceId: '22222222-2222-2222-2222-222222222222',
    startsAt: '2026-12-15T08:00:00.000Z',
    endsAt: '2026-12-15T09:00:00.000Z',
    kind: 'personal',
  });
});

test('mapBookingBusy отдаёт интервалы и ссылки без адреса', () => {
  const mapped = mapBookingBusy({
    starts_at: new Date('2026-12-15T10:00:00.000Z'),
    ends_at: new Date('2026-12-15T12:00:00.000Z'),
    occupied_starts_at: new Date('2026-12-15T09:30:00.000Z'),
    occupied_ends_at: new Date('2026-12-15T12:30:00.000Z'),
    service_id: '22222222-2222-2222-2222-222222222222',
    request_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    people: 4,
    address: 'Маяковского 47а',
    created_by: 'admin',
    price_snapshot: '1500.00',
  });
  assert.deepEqual(mapped, {
    startsAt: '2026-12-15T10:00:00.000Z',
    endsAt: '2026-12-15T12:00:00.000Z',
    occupiedStartsAt: '2026-12-15T09:30:00.000Z',
    occupiedEndsAt: '2026-12-15T12:30:00.000Z',
    serviceId: '22222222-2222-2222-2222-222222222222',
    requestId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    people: 4,
  });
});

test('mapSetting и mapSettingVersion сохраняют JSON и версию', () => {
  const setting = mapSetting({
    key: 'booking.start_window',
    value: { from: '11:00', to: '18:00' },
    version: 3,
    updated_by: 'owner',
    created_at: null,
    updated_at: null,
  });
  assert.deepEqual(setting.value, { from: '11:00', to: '18:00' });
  assert.equal(setting.version, 3);
  assert.equal(setting.updatedBy, 'owner');

  const old = mapSettingVersion({
    id: '9',
    key: 'booking.start_window',
    value: { from: '10:00', to: '18:00' },
    version: 2,
    changed_by: 'owner',
    changed_at: new Date('2026-11-01T00:00:00.000Z'),
  });
  assert.equal(old.id, '9');
  assert.equal(old.version, 2);
  assert.equal(old.changedAt, '2026-11-01T00:00:00.000Z');
});

test('mapAuditEvent сохраняет источник, сущность, канал и before/after', () => {
  const mapped = mapAuditEvent({
    id: '12',
    actor: 'owner',
    source: 'ai',
    channel: 'max_text',
    action: 'update_service',
    entity_type: 'service',
    entity_id: '11111111-1111-1111-1111-111111111111',
    before: { durationMin: 120 },
    after: { durationMin: 150 },
    context: { intent: 'update_service' },
    input_hash: 'a'.repeat(64),
    confirmed_by: '22222222-2222-2222-2222-222222222222',
    created_at: new Date('2026-12-02T10:00:00.000Z'),
  });

  assert.equal(mapped.id, '12');
  assert.equal(mapped.source, 'ai');
  assert.equal(mapped.channel, 'max_text');
  assert.equal(mapped.inputHash, 'a'.repeat(64));
  assert.equal(mapped.confirmedBy, '22222222-2222-2222-2222-222222222222');
  assert.deepEqual(mapped.context, { intent: 'update_service' });
  assert.deepEqual(mapped.before, { durationMin: 120 });
  assert.deepEqual(mapped.after, { durationMin: 150 });
  assert.equal(mapped.createdAt, '2026-12-02T10:00:00.000Z');
});
