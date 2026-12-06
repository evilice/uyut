// Integration-проверки cutover: HTTP → createRequest → PostgreSQL → outbox.
// Запускаются только с TEST_DATABASE_URL (`npm run test:db`); MAX не вызывается.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { createHandler } from '../../app.js';
import { loadConfig } from '../../config.js';
import { createPool, withTransaction } from '../../../../packages/core/src/db/pool.js';
import { createRequest } from '../../../../packages/core/src/services/requests.js';
import { createTestPool, resetAndMigrate, testDatabaseUrl } from '../../../../packages/core/test/helpers/db.js';

const NOW = new Date('2026-12-02T09:00:00Z');
const config = loadConfig({ PUBLIC_DIR: process.cwd() });
const logger = { warn: () => {}, error: () => {}, log: () => {} };
const maxSent = [];

const BOOKING = {
  formType: 'booking',
  name: 'Анна',
  contact: 'Телефон',
  phone: '+7 (908) 540-38-88',
  workshop: 'Гончарный круг',
  people: '2',
  date: '2026-12-05T12:00',
  comment: 'Хотим впервые',
  personalDataConsent: 'Да',
};

const EVENT = {
  formType: 'event',
  name: 'Пётр',
  contact: 'Телефон',
  phone: '89085403888',
  format: 'Корпоратив',
  guests: '10',
  eventDate: '2026-12-06',
  place: 'Кафе',
  personalDataConsent: 'Да',
};

const CERTIFICATE = {
  formType: 'certificate',
  name: 'Мария',
  contact: 'E-mail',
  email: 'maria@example.org',
  sum: '5000',
  personalDataConsent: 'Да',
};

let pool;
let server;
let base;

async function startServer(handler) {
  const httpServer = http.createServer(handler);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  return {
    server: httpServer,
    base: `http://127.0.0.1:${httpServer.address().port}`,
  };
}

function post(body, idempotencyKey) {
  const headers = { 'Content-Type': 'application/json' };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  return fetch(`${base}/api/feedback`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

before(async () => {
  pool = createTestPool();
  await resetAndMigrate(pool);
  const handler = createHandler({
    config,
    maxClient: {
      send: async (text) => maxSent.push(text),
      queueDepth: () => 0,
    },
    createRequest: (input, options) => createRequest(input, { pool, ...options }),
    logger,
    now: () => NOW,
    rateLimiter: { check: () => ({ allow: true, retryAfter: 0 }) },
  });
  ({ server, base } = await startServer(handler));
});

beforeEach(async () => {
  maxSent.length = 0;
  await resetAndMigrate(pool);
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await pool.end();
});

test('три режима формы сохраняются в БД, outbox создаётся, MAX не вызывается', async () => {
  for (const [body, key] of [
    [BOOKING, 'booking-key'],
    [EVENT, 'event-key'],
    [CERTIFICATE, 'certificate-key'],
  ]) {
    const res = await post(body, key);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { success: true, message: 'Заявка передана оператору.' });
  }
  assert.equal(maxSent.length, 0, 'API не отправляет в MAX');

  const requests = await pool.query(
    'SELECT form_type, client_name, payload, status FROM requests ORDER BY number',
  );
  assert.equal(requests.rows.length, 3);
  assert.deepEqual(requests.rows.map((r) => r.form_type), ['booking', 'event', 'certificate']);
  assert.deepEqual(requests.rows.map((r) => r.status), ['new', 'new', 'new']);
  assert.equal(requests.rows[0].payload.workshop, 'Гончарный круг');
  assert.equal(requests.rows[1].payload.format, 'Корпоратив');
  assert.equal(requests.rows[2].payload.sum, '5000');

  const outbox = await pool.query(
    "SELECT type, payload FROM outbox_events ORDER BY created_at, id",
  );
  assert.equal(outbox.rows.length, 3);
  for (const row of outbox.rows) {
    assert.equal(row.type, 'request.created');
    assert.equal('phone' in row.payload, false);
    assert.equal('email' in row.payload, false);
    assert.equal('name' in row.payload, false);
    assert.equal('comment' in row.payload, false);
    assert.ok(row.payload.requestId);
  }

  const history = await pool.query('SELECT count(*)::int AS n FROM request_status_history');
  assert.equal(history.rows[0].n, 3);
  const audit = await pool.query(
    "SELECT count(*)::int AS n FROM audit_events WHERE action = 'request.create'",
  );
  assert.equal(audit.rows[0].n, 3);
});

test('версия согласия берётся из реестра, прошлые заявки не меняются', async () => {
  assert.equal((await post(BOOKING, 'consent-v1')).status, 200);
  const first = await pool.query('SELECT consent_version FROM requests');
  assert.equal(first.rows[0].consent_version, '2026-12-06');

  // Новая утверждённая редакция становится активной для следующих заявок.
  await withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO consent_versions (version, document_url, approved_by, approved_at)
       VALUES ('2027-01-15', '/consent-2027-01-15.html', 'owner', '2027-01-15T12:00:00+04:00')`,
    );
  });

  assert.equal((await post(BOOKING, 'consent-v2')).status, 200);
  const rows = await pool.query('SELECT consent_version FROM requests ORDER BY number');
  assert.deepEqual(
    rows.rows.map((row) => row.consent_version),
    ['2026-12-06', '2027-01-15'],
  );

  // Повтор старой заявки после активации новой редакции не создаёт дубль:
  // серверная версия согласия не входит в смысл запроса клиента.
  assert.equal((await post(BOOKING, 'consent-v1')).status, 200);
  const count = await pool.query('SELECT count(*)::int AS n FROM requests');
  assert.equal(count.rows[0].n, 2);
});

test('повтор с тем же ключом не создаёт вторую заявку', async () => {
  assert.equal((await post(BOOKING, 'repeat-key')).status, 200);
  assert.equal((await post(BOOKING, 'repeat-key')).status, 200);

  const requests = await pool.query('SELECT count(*)::int AS n FROM requests');
  assert.equal(requests.rows[0].n, 1);
  const history = await pool.query('SELECT count(*)::int AS n FROM request_status_history');
  assert.equal(history.rows[0].n, 1);
  const outbox = await pool.query('SELECT count(*)::int AS n FROM outbox_events');
  assert.equal(outbox.rows[0].n, 1);
});

test('тот же ключ с другими данными → 409, второй заявки нет', async () => {
  assert.equal((await post(BOOKING, 'conflict-key')).status, 200);
  const conflict = await post({ ...BOOKING, name: 'Другая' }, 'conflict-key');
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), {
    success: false,
    message: 'Заявка уже была отправлена. Чтобы изменить данные, позвоните в мастерскую.',
  });
  const requests = await pool.query('SELECT count(*)::int AS n FROM requests');
  assert.equal(requests.rows[0].n, 1);
});

test('неактивная услуга → 422, заявка не создаётся, MAX не вызывается', async () => {
  await withTransaction(pool, async (client) => {
    const resource = await client.query(
      'INSERT INTO resources (name) VALUES ($1) RETURNING id',
      ['Мастерская'],
    );
    const service = await client.query(
      `INSERT INTO services (slug, title, kind, duration_min, capacity_max, active)
       VALUES ('inactive-pottery', 'Гончарный круг', 'workshop', 120, 8, false)
       RETURNING id`,
    );
    await client.query(
      'INSERT INTO service_resources (service_id, resource_id) VALUES ($1, $2)',
      [service.rows[0].id, resource.rows[0].id],
    );
  });
  const res = await post(BOOKING, 'inactive-service-key');
  assert.equal(res.status, 422);
  assert.deepEqual(await res.json(), {
    success: false,
    message: 'Услуга недоступна.',
    field: 'serviceId',
  });
  const requests = await pool.query('SELECT count(*)::int AS n FROM requests');
  assert.equal(requests.rows[0].n, 0);
  assert.equal(maxSent.length, 0);
});

test('недоступная БД → 503, заявка не уходит в MAX', async () => {
  const downPool = createPool({
    connectionString: 'postgres://uyut:uyut@127.0.0.1:1/uyut_test',
    connectionTimeoutMillis: 500,
  });
  try {
    const handler = createHandler({
      config,
      maxClient: {
        send: async (text) => maxSent.push(text),
        queueDepth: () => 0,
      },
      createRequest: (input, options) => createRequest(input, { pool: downPool, ...options }),
      logger,
      now: () => NOW,
      rateLimiter: { check: () => ({ allow: true, retryAfter: 0 }) },
    });
    const down = await startServer(handler);
    try {
      const res = await fetch(`${down.base}/api/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'down-key' },
        body: JSON.stringify(BOOKING),
      });
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), {
        success: false,
        message: 'Не удалось отправить заявку. Позвоните в мастерскую или повторите попытку позже.',
      });
      assert.equal(maxSent.length, 0);
    } finally {
      await new Promise((resolve) => down.server.close(resolve));
    }
  } finally {
    await downPool.end().catch(() => {});
  }
});

test('исчерпанный пул → 503, а не 500', async () => {
  const limited = createPool({
    connectionString: testDatabaseUrl(),
    max: 1,
    // 1 с: с запасом на первое соединение в CI; ожидание в POST тоже
    // ограничено этим значением, поэтому тест детерминированно получает 503.
    connectionTimeoutMillis: 1000,
  });
  const held = await limited.connect();
  try {
    const handler = createHandler({
      config,
      maxClient: {
        send: async (text) => maxSent.push(text),
        queueDepth: () => 0,
      },
      createRequest: (input, options) => createRequest(input, { pool: limited, ...options }),
      logger,
      now: () => NOW,
      rateLimiter: { check: () => ({ allow: true, retryAfter: 0 }) },
    });
    const busy = await startServer(handler);
    try {
      const res = await fetch(`${busy.base}/api/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'pool-timeout-key' },
        body: JSON.stringify(BOOKING),
      });
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), {
        success: false,
        message: 'Не удалось отправить заявку. Позвоните в мастерскую или повторите попытку позже.',
      });
      assert.equal(maxSent.length, 0);
    } finally {
      await new Promise((resolve) => busy.server.close(resolve));
    }
  } finally {
    held.release();
    await limited.end().catch(() => {});
  }
});
