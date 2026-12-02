import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  OUTBOX_EVENT_CATALOG,
  OUTBOX_EVENT_TYPES,
  normalizeOutboxEvent,
} from '../../src/domain/outbox-events.js';

const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
const SERVICE_ID = '22222222-2222-4222-8222-222222222222';
const OCCURRED_AT = new Date('2026-12-02T10:00:00Z');

function requestCreated(overrides = {}) {
  return {
    type: OUTBOX_EVENT_TYPES.REQUEST_CREATED,
    version: 1,
    dedupeKey: `request.created:${REQUEST_ID}`,
    payload: {
      requestId: REQUEST_ID,
      status: 'new',
      source: 'site',
      formType: 'booking',
      serviceId: SERVICE_ID,
      resourceId: null,
    },
    occurredAt: OCCURRED_AT,
    ...overrides,
  };
}

test('каталог фиксирует версии и безопасные поля событий', () => {
  // R1-типы — обязательная часть каталога; booking.*/digest.* добавятся позже.
  for (const type of ['request.created', 'request.status_changed', 'alert.raised']) {
    assert.ok(OUTBOX_EVENT_CATALOG[type], `нет типа ${type}`);
  }
  for (const [type, definition] of Object.entries(OUTBOX_EVENT_CATALOG)) {
    assert.equal(definition.version, 1, `версия ${type}`);
    for (const field of Object.keys(definition.fields)) {
      assert.doesNotMatch(
        field,
        /name|phone|email|contact|comment|address|payload/i,
        `${type}.${field} не должен содержать ПДн`,
      );
    }
  }
});

test('request.created нормализуется и заполняет nullable-поля', () => {
  const normalized = normalizeOutboxEvent(requestCreated());
  assert.deepEqual(normalized, {
    type: 'request.created',
    version: 1,
    dedupeKey: `request.created:${REQUEST_ID}`,
    payload: {
      requestId: REQUEST_ID,
      status: 'new',
      source: 'site',
      formType: 'booking',
      serviceId: SERVICE_ID,
      resourceId: null,
    },
    occurredAt: '2026-12-02T10:00:00.000Z',
  });

  // Отсутствующие nullable-поля не делают форму события нестабильной.
  const payload = { ...requestCreated().payload };
  delete payload.serviceId;
  delete payload.resourceId;
  const minimal = normalizeOutboxEvent(requestCreated({ payload }));
  assert.equal(minimal.payload.serviceId, null);
  assert.equal(minimal.payload.resourceId, null);
});

test('request.status_changed и alert.raised проходят по каталогу', () => {
  const changed = normalizeOutboxEvent({
    type: OUTBOX_EVENT_TYPES.REQUEST_STATUS_CHANGED,
    version: 1,
    dedupeKey: `request.status_changed:${REQUEST_ID}:2`,
    payload: { requestId: REQUEST_ID, from: 'new', to: 'pending', version: 2 },
    occurredAt: '2026-12-02T11:00:00Z',
  });
  assert.deepEqual(changed.payload, {
    requestId: REQUEST_ID,
    from: 'new',
    to: 'pending',
    version: 2,
  });
  assert.equal(changed.occurredAt, '2026-12-02T11:00:00.000Z');

  const alert = normalizeOutboxEvent({
    type: OUTBOX_EVENT_TYPES.ALERT_RAISED,
    version: 1,
    dedupeKey: 'alert.raised:db_unavailable:2026-12-02',
    payload: { code: 'db_unavailable', severity: 'critical' },
    occurredAt: OCCURRED_AT,
  });
  assert.deepEqual(alert.payload, { code: 'db_unavailable', severity: 'critical' });
});

test('неизвестный тип, версия и поле события отклоняются', () => {
  for (const type of ['booking.created', '__proto__', 'constructor', 'toString']) {
    assert.throws(
      () => normalizeOutboxEvent(requestCreated({ type })),
      /неизвестный тип события/,
      `тип ${type}`,
    );
  }
  assert.throws(
    () => normalizeOutboxEvent(requestCreated({ version: 2 })),
    /ожидается version=1/,
  );
  assert.throws(
    () => normalizeOutboxEvent(requestCreated({ payload: { ...requestCreated().payload, extra: 1 } })),
    /поле payload\.extra не разрешено/,
  );
  assert.throws(
    () => normalizeOutboxEvent(requestCreated({ unexpected: true })),
    /неизвестное поле события unexpected/,
  );
});

test('payload не пропускает ПДн и свободный текст', () => {
  const payload = {
    ...requestCreated().payload,
    clientName: 'Анна',
    contactValue: '+7 (908) 540-38-88',
    comment: 'Хотим впервые',
  };
  assert.throws(
    () => normalizeOutboxEvent(requestCreated({ payload })),
    /payload\.clientName не разрешено/,
  );

  assert.throws(
    () =>
      normalizeOutboxEvent({
        type: OUTBOX_EVENT_TYPES.ALERT_RAISED,
        version: 1,
        dedupeKey: 'alert.raised:test',
        payload: { code: 'Позвоните Анне', severity: 'warning' },
        occurredAt: OCCURRED_AT,
      }),
    /payload\.code должен быть техническим кодом/,
  );
});

test('обязательные поля и значения проверяются до записи', () => {
  const missing = { ...requestCreated().payload };
  delete missing.requestId;
  assert.throws(
    () => normalizeOutboxEvent(requestCreated({ payload: missing })),
    /payload\.requestId обязательно/,
  );

  assert.throws(
    () => normalizeOutboxEvent(requestCreated({ payload: { ...requestCreated().payload, requestId: 'not-uuid' } })),
    /payload\.requestId должен быть UUID/,
  );
  assert.throws(
    () => normalizeOutboxEvent(requestCreated({ payload: { ...requestCreated().payload, status: 'unknown' } })),
    /payload\.status должен быть одним из/,
  );
  assert.throws(
    () => normalizeOutboxEvent(requestCreated({ payload: [] })),
    /payload события request\.created должен быть объектом/,
  );
  assert.throws(
    () =>
      normalizeOutboxEvent({
        type: OUTBOX_EVENT_TYPES.REQUEST_STATUS_CHANGED,
        version: 1,
        dedupeKey: `request.status_changed:${REQUEST_ID}:1`,
        payload: { requestId: REQUEST_ID, from: 'new', to: 'pending', version: 1 },
        occurredAt: OCCURRED_AT,
      }),
    /payload\.version должен быть целым числом >= 2/,
  );
});

test('dedupeKey и occurredAt проверяются по формату', () => {
  for (const dedupeKey of ['', 'has space', 'кириллица', '-starts-with-dash', 'x'.repeat(256)]) {
    assert.throws(
      () => normalizeOutboxEvent(requestCreated({ dedupeKey })),
      /dedupeKey должен быть техническим идентификатором/,
      `dedupeKey: ${dedupeKey.slice(0, 20)}`,
    );
  }

  for (const occurredAt of [
    null,
    undefined,
    'not-a-date',
    '2026-12-02T11:00:00',
    123,
  ]) {
    assert.throws(
      () => normalizeOutboxEvent(requestCreated({ occurredAt })),
      /occurredAt должен быть Date или ISO-датой с таймзоной/,
    );
  }
});
