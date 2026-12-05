// US-23/T-06: graceful shutdown API на уровне процесса.
// Реальный процесс apps/api/index.js: SIGTERM посреди запроса (INSERT
// заблокирован таблицей) — активный запрос завершается после снятия блокировки,
// процесс выходит с кодом 0, новые соединения не принимаются, в логах нет ПДн.
// Запускается только с TEST_DATABASE_URL (`npm run test:db`); MAX не вызывается.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createTestPool,
  resetAndMigrate,
  testDatabaseUrl,
} from '../../../../packages/core/test/helpers/db.js';

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const ENTRY = path.join(ROOT, 'apps/api/index.js');

// Дата заведомо в будущем: процесс живёт с реальными часами, а валидация
// отклоняет прошедшие даты до обращения к БД.
const FUTURE_DATE = `${new Date().getFullYear() + 1}-06-15T12:00`;

const BOOKING = {
  formType: 'booking',
  name: 'Анна',
  contact: 'Телефон',
  phone: '+7 (908) 540-38-88',
  workshop: 'Гончарный круг',
  people: '2',
  date: FUTURE_DATE,
  comment: 'Хотим впервые',
  personalDataConsent: 'Да',
};

const pool = createTestPool();
let child = null;
let holder = null;

after(async () => {
  if (child && child.exitCode === null) {
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
  }
  // Освобождаем клиента блокировки даже при падении теста: иначе pool.end()
  // будет вечно ждать Checked-out соединение.
  if (holder) {
    try {
      await holder.query('ROLLBACK');
    } catch {
      // соединение уже закрыто
    }
    holder.release();
    holder = null;
  }
  await pool.end();
});

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`Не дождались: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('SIGTERM посреди запроса: активный запрос завершается, выход 0, без ПДн в логах', async () => {
  await resetAndMigrate(pool);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;

  const logs = [];
  child = spawn(process.execPath, [ENTRY], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_DIR: path.join(ROOT, 'apps/web'),
      DATABASE_URL: testDatabaseUrl(),
      NODE_ENV: 'test',
      SITE_ORIGIN: '',
      MAX_BOT_TOKEN: '',
      MAX_CHAT_ID: '',
      METRICS_TOKEN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => logs.push(String(chunk)));
  child.stderr.on('data', (chunk) => logs.push(String(chunk)));
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));

  await waitFor(async () => {
    try {
      const res = await fetch(`${base}/api/health`);
      return res.status === 200;
    } catch {
      return false;
    }
  }, 10_000, 'старт API');

  // Блокируем INSERT заявки: запрос «в полёте» ждёт снятия блокировки.
  holder = await pool.connect();
  await holder.query('BEGIN');
  await holder.query('LOCK TABLE idempotency_keys, requests IN ACCESS EXCLUSIVE MODE');

  const inflight = fetch(`${base}/api/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'shutdown-drill' },
    body: JSON.stringify(BOOKING),
  });
  // Страховка от unhandledRejection, если тест упадёт до await inflight.
  inflight.catch(() => {});

  await waitFor(async () => {
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
    );
    return rows[0].n >= 1;
  }, 5_000, 'запрос заблокирован таблицей');

  child.kill('SIGTERM');
  await waitFor(() => logs.join('').includes('SIGTERM: останавливаю сервер.'), 5_000, 'лог SIGTERM');

  // Новые соединения после server.close() отклоняются (ECONNREFUSED).
  // Drain сам по себе health не гасит, поэтому успешный 200 здесь означал
  // бы, что listener ещё принимает соединения — это провал теста.
  try {
    const res = await fetch(`${base}/api/health`);
    assert.notEqual(res.status, 200, 'после SIGTERM новые соединения не обслуживаются');
  } catch {
    // ECONNREFUSED — ожидаемый вариант: listener уже закрыт.
  }

  // Снимаем блокировку: активный запрос обязан завершиться успешно.
  await holder.query('COMMIT');
  holder.release();
  holder = null;

  const res = await Promise.race([
    inflight,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error('запрос не завершился за 10 с')), 10_000).unref();
    }),
  ]);
  assert.equal(res.status, 200, 'запрос, начатый до SIGTERM, завершается успешно');
  assert.deepEqual(await res.json(), { success: true, message: 'Заявка передана оператору.' });

  const { code, signal } = await Promise.race([
    exited,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error('процесс не вышел за 10 с')), 10_000).unref();
    }),
  ]);
  assert.equal(signal, null, 'выход не по сигналу (не SIGKILL/SIGTERM default)');
  assert.equal(code, 0, 'graceful shutdown завершается кодом 0');

  // Заявка сохранена, событие outbox на месте.
  const requests = await pool.query('SELECT count(*)::int AS n FROM requests');
  assert.equal(requests.rows[0].n, 1);
  const outbox = await pool.query('SELECT count(*)::int AS n FROM outbox_events');
  assert.equal(outbox.rows[0].n, 1);

  // В логах нет ПДн и секретов. Фрагменты телефона — со скобками/дефисами:
  // голые цифры могли бы случайно совпасть с ephemeral-портом в стартовом логе.
  const output = logs.join('');
  for (const secret of ['Анна', '(908)', 'Хотим впервые', '540-38-88']) {
    assert.equal(output.includes(secret), false, `ПДн в логах: ${secret}`);
  }
  const password = new URL(testDatabaseUrl()).password;
  if (password) assert.equal(output.includes(password), false, 'пароль БД в логах');
});