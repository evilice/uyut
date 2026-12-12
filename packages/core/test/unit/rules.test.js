// Unit-проверки сервиса правил (US-01/T-05): валидация полей услуги,
// пересечений рабочих окон, блокировок, настроек и диагностики стартов.
// БД и HTTP не нужны.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  RULES_ERROR,
  RulesServiceError,
  diagnoseBookingRules,
  validateCalendarBlock,
  validateServiceUpdate,
  validateSettingKey,
  validateSettingValue,
  validateWorkingHours,
} from '../../src/services/rules.js';

const RESOURCE_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_RESOURCE_ID = '00000000-0000-4000-8000-000000000002';

function currentService(overrides = {}) {
  return {
    id: '10000000-0000-4000-8000-000000000001',
    slug: 'vase',
    title: 'Ваза',
    kind: 'workshop',
    durationMin: 150,
    capacityMin: 1,
    capacityMax: 8,
    bufferBeforeMin: 30,
    bufferAfterMin: 30,
    price: '5000.00',
    requiresAddress: false,
    active: true,
    archivedAt: null,
    version: 1,
    ...overrides,
  };
}

function snapshot(overrides = {}) {
  return {
    date: '2026-12-14',
    weekday: 1,
    workingHours: [
      { dayOfWeek: 1, opensAt: '11:00', closesAt: '18:00', active: true },
    ],
    blocks: [],
    services: [
      {
        id: '20000000-0000-4000-8000-000000000001',
        slug: 'vase',
        title: 'Ваза',
        kind: 'workshop',
        durationMin: 90,
        capacityMin: 1,
        capacityMax: 8,
        bufferBeforeMin: 30,
        bufferAfterMin: 30,
        active: true,
        archivedAt: null,
      },
    ],
    ...overrides,
  };
}

function rejects(fn, code, field) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof RulesServiceError);
    assert.equal(error.code, code);
    assert.equal(error.status, 422);
    if (field !== undefined) assert.equal(error.field, field);
    return true;
  });
}

test('слияние патча услуги валидирует поля и не меняет неизменённое', () => {
  const service = currentService();
  const result = validateServiceUpdate(service, { durationMin: 90 }, [RESOURCE_ID]);

  assert.equal(result.changed, true);
  assert.equal(result.updates.durationMin, 90);
  assert.equal(result.updates.title, 'Ваза');
  assert.equal(result.updates.price, '5000.00');
  assert.deepEqual(result.resourceIds, [RESOURCE_ID]);
  assert.equal(result.resourcesChanged, false);

  const noop = validateServiceUpdate(service, { title: 'Ваза' }, [RESOURCE_ID]);
  assert.equal(noop.changed, false);
});

test('услуга: диапазоны, вид, цена и адрес проверяются на сервере', () => {
  const service = currentService();

  rejects(
    () => validateServiceUpdate(service, { durationMin: 0 }, []),
    RULES_ERROR.SERVICE_DURATION_INVALID,
    'durationMin',
  );
  rejects(
    () => validateServiceUpdate(service, { durationMin: -90 }, []),
    RULES_ERROR.SERVICE_DURATION_INVALID,
    'durationMin',
  );
  rejects(
    () => validateServiceUpdate(service, { durationMin: 1.5 }, []),
    RULES_ERROR.SERVICE_DURATION_INVALID,
    'durationMin',
  );
  rejects(
    () => validateServiceUpdate(service, { durationMin: 1441 }, []),
    RULES_ERROR.SERVICE_DURATION_INVALID,
    'durationMin',
  );
  rejects(
    () => validateServiceUpdate(service, { durationMin: 2 ** 31 }, []),
    RULES_ERROR.SERVICE_DURATION_INVALID,
    'durationMin',
  );
  rejects(
    () => validateServiceUpdate(service, { bufferBeforeMin: -1 }, []),
    RULES_ERROR.SERVICE_BUFFERS_INVALID,
    'bufferBeforeMin',
  );
  rejects(
    () => validateServiceUpdate(service, { bufferAfterMin: -1 }, []),
    RULES_ERROR.SERVICE_BUFFERS_INVALID,
    'bufferAfterMin',
  );
  rejects(
    () => validateServiceUpdate(service, { bufferAfterMin: 1441 }, []),
    RULES_ERROR.SERVICE_BUFFERS_INVALID,
    'bufferAfterMin',
  );
  rejects(
    () => validateServiceUpdate(service, { capacityMax: 0 }, []),
    RULES_ERROR.SERVICE_CAPACITY_INVALID,
    'capacityMax',
  );
  rejects(
    () => validateServiceUpdate(service, { capacityMin: 0 }, []),
    RULES_ERROR.SERVICE_CAPACITY_INVALID,
    'capacityMin',
  );
  rejects(
    () => validateServiceUpdate(service, { capacityMax: 1001 }, []),
    RULES_ERROR.SERVICE_CAPACITY_INVALID,
    'capacityMax',
  );
  rejects(
    () => validateServiceUpdate(service, { capacityMax: 2 ** 31 }, []),
    RULES_ERROR.SERVICE_CAPACITY_INVALID,
    'capacityMax',
  );
  rejects(
    () => validateServiceUpdate(service, { capacityMax: 0, capacityMin: 5 }, []),
    RULES_ERROR.SERVICE_CAPACITY_INVALID,
    'capacityMax',
  );
  rejects(
    () => validateServiceUpdate(service, { kind: 'party' }, []),
    RULES_ERROR.SERVICE_KIND_INVALID,
    'kind',
  );
  rejects(
    () => validateServiceUpdate(service, { title: '   ' }, []),
    RULES_ERROR.SERVICE_TITLE_INVALID,
    'title',
  );
  rejects(
    () => validateServiceUpdate(service, { price: -1 }, []),
    RULES_ERROR.SERVICE_PRICE_INVALID,
    'price',
  );
  rejects(
    () => validateServiceUpdate(service, { price: '10.999' }, []),
    RULES_ERROR.SERVICE_PRICE_INVALID,
    'price',
  );
  rejects(
    () => validateServiceUpdate(service, { requiresAddress: 'yes' }, []),
    RULES_ERROR.SERVICE_ADDRESS_INVALID,
    'requiresAddress',
  );
  rejects(
    () => validateServiceUpdate(service, { slug: 'new' }, []),
    RULES_ERROR.SERVICE_FIELD_UNKNOWN,
    'slug',
  );

  const price = validateServiceUpdate(service, { price: 1999.5 }, []);
  assert.equal(price.updates.price, '1999.50');
});

test('услуга: связь с ресурсами не может быть пустой и должна состоять из UUID', () => {
  const service = currentService();

  rejects(
    () => validateServiceUpdate(service, { resourceIds: [] }, []),
    RULES_ERROR.SERVICE_RESOURCE_REQUIRED,
    'resourceIds',
  );
  rejects(
    () => validateServiceUpdate(service, { resourceIds: ['not-a-uuid'] }, []),
    RULES_ERROR.SERVICE_RESOURCE_INVALID,
    'resourceIds',
  );
  rejects(
    () => validateServiceUpdate(service, { resourceIds: [RESOURCE_ID, RESOURCE_ID] }, []),
    RULES_ERROR.SERVICE_RESOURCE_INVALID,
    'resourceIds',
  );

  const added = validateServiceUpdate(
    service,
    { resourceIds: [OTHER_RESOURCE_ID, RESOURCE_ID] },
    [RESOURCE_ID],
  );
  assert.equal(added.changed, true);
  assert.equal(added.resourcesChanged, true);
  assert.deepEqual(added.resourceIds, [RESOURCE_ID, OTHER_RESOURCE_ID]);
});

test('рабочие часы: примыкающие окна допустимы, пересечения отклоняются', () => {
  const windows = validateWorkingHours([
    { dayOfWeek: 2, opensAt: '09:00', closesAt: '12:00' },
    { dayOfWeek: 1, opensAt: '18:00', closesAt: '19:00' },
    { dayOfWeek: 1, opensAt: '11:00', closesAt: '18:00' },
  ]);

  assert.deepEqual(windows, [
    { dayOfWeek: 1, opensAt: '11:00', closesAt: '18:00' },
    { dayOfWeek: 1, opensAt: '18:00', closesAt: '19:00' },
    { dayOfWeek: 2, opensAt: '09:00', closesAt: '12:00' },
  ]);
  assert.deepEqual(validateWorkingHours([]), []);

  rejects(
    () =>
      validateWorkingHours([
        { dayOfWeek: 1, opensAt: '11:00', closesAt: '18:00' },
        { dayOfWeek: 1, opensAt: '17:30', closesAt: '19:00' },
      ]),
    RULES_ERROR.WORKING_HOURS_OVERLAP,
    'windows[1].opensAt',
  );
  // Индекс в ошибке относится к исходному порядку формы, а не к сортировке.
  rejects(
    () =>
      validateWorkingHours([
        { dayOfWeek: 1, opensAt: '17:30', closesAt: '19:00' },
        { dayOfWeek: 1, opensAt: '11:00', closesAt: '18:00' },
      ]),
    RULES_ERROR.WORKING_HOURS_OVERLAP,
    'windows[0].opensAt',
  );
  rejects(
    () => validateWorkingHours([{ dayOfWeek: 0, opensAt: '11:00', closesAt: '18:00' }]),
    RULES_ERROR.WORKING_HOURS_INVALID,
    'windows[0].dayOfWeek',
  );
  rejects(
    () => validateWorkingHours([{ dayOfWeek: 1, opensAt: '18:00', closesAt: '18:00' }]),
    RULES_ERROR.WORKING_HOURS_INVALID,
    'windows[0].closesAt',
  );
  rejects(
    () => validateWorkingHours([{ dayOfWeek: 1, opensAt: '25:00', closesAt: '26:00' }]),
    RULES_ERROR.WORKING_HOURS_INVALID,
    'windows[0].opensAt',
  );
  rejects(
    () =>
      validateWorkingHours([
        { dayOfWeek: 1, opensAt: '11:00', closesAt: '18:00', note: 'x' },
      ]),
    RULES_ERROR.WORKING_HOURS_INVALID,
    'windows[0].note',
  );
  rejects(() => validateWorkingHours(null), RULES_ERROR.WORKING_HOURS_INVALID, 'windows');
});

test('блокировка: вид, интервал и заметка проверяются до записи', () => {
  const block = validateCalendarBlock({
    startsAt: '2026-12-15T09:00:00Z',
    endsAt: '2026-12-15T12:00:00Z',
    kind: 'vacation',
    note: '  отпуск  ',
  });
  assert.deepEqual(block, {
    startsAt: '2026-12-15T09:00:00.000Z',
    endsAt: '2026-12-15T12:00:00.000Z',
    kind: 'vacation',
    note: 'отпуск',
  });

  rejects(
    () =>
      validateCalendarBlock({
        startsAt: '2026-12-15T09:00:00Z',
        endsAt: '2026-12-15T12:00:00Z',
        kind: 'holiday',
      }),
    RULES_ERROR.CALENDAR_BLOCK_KIND_INVALID,
    'kind',
  );
  rejects(
    () =>
      validateCalendarBlock({
        startsAt: '2026-12-15T12:00:00Z',
        endsAt: '2026-12-15T12:00:00Z',
        kind: 'repair',
      }),
    RULES_ERROR.CALENDAR_BLOCK_INTERVAL_INVALID,
    'startsAt',
  );
  rejects(
    () =>
      validateCalendarBlock({
        startsAt: '2026-12-15T09:00',
        endsAt: '2026-12-15T12:00',
        kind: 'repair',
      }),
    RULES_ERROR.CALENDAR_BLOCK_INTERVAL_INVALID,
    'startsAt',
  );
  rejects(
    () =>
      validateCalendarBlock({
        startsAt: '2026-12-15T09:00:00Z',
        endsAt: '2026-12-15T12:00:00Z',
        kind: 'repair',
        note: 'x'.repeat(501),
      }),
    RULES_ERROR.CALENDAR_BLOCK_NOTE_INVALID,
    'note',
  );
  rejects(
    () =>
      validateCalendarBlock({
        startsAt: '2026-12-15T09:00:00Z',
        endsAt: '2026-12-15T12:00:00Z',
        kind: 'repair',
        note: 123,
      }),
    RULES_ERROR.CALENDAR_BLOCK_NOTE_INVALID,
    'note',
  );
});

test('настройка: ключ и JSON-значение проверяются до БД', () => {
  assert.equal(validateSettingKey('booking.window'), 'booking.window');
  rejects(() => validateSettingKey('Booking'), RULES_ERROR.SETTING_KEY_INVALID, 'key');
  rejects(() => validateSettingKey('1bad'), RULES_ERROR.SETTING_KEY_INVALID, 'key');
  rejects(() => validateSettingKey('with space'), RULES_ERROR.SETTING_KEY_INVALID, 'key');

  const value = { opensAt: '11:00', limits: [1, 2], enabled: true, note: null };
  assert.deepEqual(validateSettingValue(value), value);
  rejects(() => validateSettingValue({ n: Number.NaN }), RULES_ERROR.SETTING_VALUE_INVALID, 'value.n');
  rejects(() => validateSettingValue({ fn: () => {} }), RULES_ERROR.SETTING_VALUE_INVALID, 'value.fn');
  rejects(() => validateSettingValue(undefined), RULES_ERROR.SETTING_VALUE_INVALID, 'value');
});

test('диагностика стартов отмечает услугу без допустимого старта', () => {
  const now = '2026-12-13T20:00:00Z';
  const healthy = diagnoseBookingRules(snapshot(), { now });
  assert.deepEqual(healthy.servicesWithoutStarts, []);
  assert.equal(healthy.services, 1);

  const tooLong = diagnoseBookingRules(
    snapshot({
      services: [{ ...snapshot().services[0], durationMin: 800 }],
    }),
    { now },
  );
  assert.equal(tooLong.servicesWithoutStarts.length, 1);
  assert.ok(tooLong.servicesWithoutStarts[0].reasons.includes('outside_hours'));

  const closed = diagnoseBookingRules(snapshot({ workingHours: [] }), { now });
  assert.equal(closed.servicesWithoutStarts.length, 1);
  assert.ok(closed.servicesWithoutStarts[0].reasons.includes('closed'));

  const inactive = diagnoseBookingRules(
    snapshot({
      services: [
        { ...snapshot().services[0], active: false },
        { ...snapshot().services[0], id: '20000000-0000-4000-8000-000000000002', archivedAt: '2026-12-01T00:00:00Z' },
      ],
    }),
    { now },
  );
  assert.deepEqual(inactive.servicesWithoutStarts, []);
  assert.equal(inactive.services, 0, 'архивные услуги не входят в знаменатель');

  assert.throws(() => diagnoseBookingRules(snapshot()), /now обязателен/);
  assert.throws(
    () => diagnoseBookingRules(snapshot({ date: '2026-02-30' }), { now }),
    /календарным днём/,
  );
});
