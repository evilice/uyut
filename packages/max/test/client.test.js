// Проверки MAX-клиента с fake fetchImpl: контракт запроса, коды ответов,
// очередь (интервалы, дедлайн, лимит, close), таймаут и очистка таймера,
// отсутствие секретов в URL и логах.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMaxClient, MaxNotConfiguredError, MaxDeliveryError, MAX_API_BASE } from '../src/client.js';

const config = (overrides = {}) => ({
  maxConfigured: true,
  maxToken: 'secret-token',
  maxChatId: '-123456789012345',
  maxMinIntervalMs: 600,
  maxQueueLimit: 20,
  maxQueueWaitMs: 10000,
  maxRequestTimeoutMs: 10000,
  ...overrides,
});

const okResponse = () => new Response('{"success":true}', { status: 200 });
const noSleep = async () => {};

function captureLogger() {
  const lines = [];
  return { lines, warn: (msg) => lines.push(msg), error: (msg) => lines.push(msg), log: () => {} };
}

test('запрос: URL, метод, заголовки, тело; токен не в URL', async () => {
  const calls = [];
  const client = createMaxClient(config(), {
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return okResponse();
    },
    sleep: noSleep,
  });
  await client.send('Проверка связи УЮТ');
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, `${MAX_API_BASE}/messages?chat_id=-123456789012345&disable_link_preview=true`);
  assert.equal(url.includes('secret-token'), false);
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, 'secret-token');
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(init.body), { text: 'Проверка связи УЮТ', format: 'html' });
  assert.ok(init.signal instanceof AbortSignal);
});

test('200 → успех; 200 success:false → MaxDeliveryError', async () => {
  const ok = createMaxClient(config(), { fetchImpl: async () => okResponse(), sleep: noSleep });
  await ok.send('текст');
  const bad = createMaxClient(config(), {
    fetchImpl: async () => new Response('{"success":false,"code":"chat_not_found"}', { status: 200 }),
    sleep: noSleep,
  });
  await assert.rejects(
    bad.send('текст'),
    (err) => err instanceof MaxDeliveryError && err.code === 'chat_not_found' && err.retryable === false,
  );
});

test('200 с не-JSON телом — ошибка доставки, а не успех', async () => {
  const client = createMaxClient(config(), {
    fetchImpl: async () => new Response('<html>waf</html>', { status: 200 }),
    sleep: noSleep,
  });
  await assert.rejects(
    client.send('текст'),
    (err) => err instanceof MaxDeliveryError && err.code === 'delivery',
  );
});

test('коды: 401 → NotConfigured; 400 payload; 403/404 access; 429/5xx delivery; тело прочитано всегда', async () => {
  const cases = [
    [401, MaxNotConfiguredError, undefined],
    [400, MaxDeliveryError, 'payload'],
    [403, MaxDeliveryError, 'access'],
    [404, MaxDeliveryError, 'access'],
    [418, MaxDeliveryError, 'access'],
    [429, MaxDeliveryError, 'delivery'],
    [500, MaxDeliveryError, 'delivery'],
    [503, MaxDeliveryError, 'delivery'],
  ];
  for (const [status, Type, code] of cases) {
    let bodyRead = false;
    const client = createMaxClient(config(), {
      fetchImpl: async () => ({
        status,
        text: async () => {
          bodyRead = true;
          return '{}';
        },
      }),
      sleep: noSleep,
    });
    await assert.rejects(
      client.send('текст'),
      (err) => err instanceof Type && (code === undefined || err.code === code),
      `status ${status}`,
    );
    assert.equal(bodyRead, true, `тело должно читаться при ${status}`);
  }
});

test('тело ответа читается всегда, даже при 500', async () => {
  let bodyRead = false;
  const client = createMaxClient(config(), {
    fetchImpl: async () => ({
      status: 500,
      text: async () => {
        bodyRead = true;
        return '{}';
      },
    }),
    sleep: noSleep,
  });
  await assert.rejects(client.send('текст'), MaxDeliveryError);
  assert.equal(bodyRead, true);
});

test('сетевая ошибка → delivery; retry нет', async () => {
  let calls = 0;
  const client = createMaxClient(config(), {
    fetchImpl: async () => {
      calls += 1;
      throw new TypeError('network');
    },
    sleep: noSleep,
  });
  await assert.rejects(client.send('текст'), (err) => err instanceof MaxDeliveryError && err.code === 'delivery');
  assert.equal(calls, 1);
});

test('таймаут: abort → delivery, таймер очищен', async (t) => {
  const created = new Set();
  const cleared = new Set();
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    const id = realSet(fn, ms);
    if (ms === 20) created.add(id);
    return id;
  });
  t.mock.method(globalThis, 'clearTimeout', (id) => {
    cleared.add(id);
    return realClear(id);
  });
  const client = createMaxClient(config(), {
    fetchImpl: (url, init) =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      }),
    sleep: noSleep,
    timeoutMs: 20,
  });
  await assert.rejects(client.send('текст'), (err) => err instanceof MaxDeliveryError && err.code === 'delivery');
  assert.ok(created.size >= 1);
  for (const id of created) assert.ok(cleared.has(id), 'таймер должен быть очищен');
});

test('очередь: интервалы между запросами ≥600 мс', async (t) => {
  let virtual = 1_000_000;
  t.mock.method(Date, 'now', () => virtual);
  const sleeps = [];
  const starts = [];
  const client = createMaxClient(config(), {
    fetchImpl: async () => {
      starts.push(virtual);
      return okResponse();
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      virtual += ms;
    },
  });
  await Promise.all([client.send('a'), client.send('b'), client.send('c')]);
  assert.equal(starts.length, 3);
  assert.deepEqual(sleeps, [600, 600]);
  for (let i = 1; i < starts.length; i += 1) {
    assert.ok(starts[i] - starts[i - 1] >= 600);
  }
});

test('очередь: дедлайн ожидания → queue_timeout без отправки', async (t) => {
  let virtual = 1_000_000;
  t.mock.method(Date, 'now', () => virtual);
  let calls = 0;
  let releaseFirst;
  const client = createMaxClient(config({ maxQueueWaitMs: 100 }), {
    fetchImpl: () => {
      calls += 1;
      if (calls === 1) return new Promise((resolve) => (releaseFirst = () => resolve(okResponse())));
      return Promise.resolve(okResponse());
    },
    sleep: noSleep,
  });
  const first = client.send('a');
  await new Promise((resolve) => setImmediate(resolve));
  const second = client.send('b');
  virtual += 150; // ожидание превысило дедлайн 100 мс
  releaseFirst();
  await first;
  await assert.rejects(second, (err) => err instanceof MaxDeliveryError && err.code === 'queue_timeout');
  assert.equal(calls, 1);
});

test('очередь: переполнение → queue_full; queueDepth считает активный', async () => {
  let releaseFirst;
  let calls = 0;
  const client = createMaxClient(config({ maxQueueLimit: 1 }), {
    fetchImpl: () => {
      calls += 1;
      if (calls === 1) return new Promise((resolve) => (releaseFirst = () => resolve(okResponse())));
      return Promise.resolve(okResponse());
    },
    sleep: noSleep,
  });
  const first = client.send('a');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.queueDepth(), 1);
  const second = client.send('b');
  assert.equal(client.queueDepth(), 2);
  await assert.rejects(client.send('c'), (err) => err instanceof MaxDeliveryError && err.code === 'queue_full');
  releaseFirst();
  await Promise.all([first, second]);
  assert.equal(client.queueDepth(), 0);
});

test('close(): ожидающие отклоняются shutdown, активный fetch завершается', async () => {
  let releaseFirst;
  const client = createMaxClient(config(), {
    fetchImpl: () => new Promise((resolve) => (releaseFirst = () => resolve(okResponse()))),
    sleep: noSleep,
  });
  const first = client.send('a');
  await new Promise((resolve) => setImmediate(resolve));
  const second = client.send('b');
  const third = client.send('c');
  client.close();
  await assert.rejects(second, (err) => err instanceof MaxDeliveryError && err.code === 'shutdown');
  await assert.rejects(third, (err) => err instanceof MaxDeliveryError && err.code === 'shutdown');
  await assert.rejects(client.send('d'), (err) => err.code === 'shutdown');
  releaseFirst();
  await first;
  assert.equal(client.queueDepth(), 0);
});

test('текст 4001 → too_long; не настроено → MaxNotConfiguredError', async () => {
  let calls = 0;
  const client = createMaxClient(config(), {
    fetchImpl: async () => {
      calls += 1;
      return okResponse();
    },
    sleep: noSleep,
  });
  await assert.rejects(client.send('x'.repeat(4001)), (err) => err instanceof MaxDeliveryError && err.code === 'too_long');
  await client.send('x'.repeat(4000));
  assert.equal(calls, 1);
  const unconfigured = createMaxClient(config({ maxConfigured: false }), { fetchImpl: async () => okResponse() });
  await assert.rejects(unconfigured.send('текст'), MaxNotConfiguredError);
});

test('логи: только status/code, без токена, chat id и текста', async () => {
  const logger = captureLogger();
  const client = createMaxClient(config(), {
    fetchImpl: async () => new Response('{"code":"forbidden"}', { status: 403 }),
    sleep: noSleep,
    logger,
  });
  await assert.rejects(client.send('секретный текст заявки'), MaxDeliveryError);
  assert.equal(logger.lines.length, 1);
  assert.match(logger.lines[0], /status=403/);
  assert.match(logger.lines[0], /forbidden/);
  for (const secret of ['secret-token', '-123456789012345', 'секретный текст']) {
    assert.equal(logger.lines[0].includes(secret), false);
  }
});