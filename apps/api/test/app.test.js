// Проверки HTTP-слоя: маршруты, статика и кэш, deny-list,
// канонический путь, Origin, тело, конвейер заявки, rate limit, drain.
// Тесты не импортируют apps/api/index.js.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { createHandler, createRateLimiter } from '../app.js';
import { loadConfig } from '../config.js';
import { MaxDeliveryError, MaxNotConfiguredError } from '../../../packages/max/src/client.js';

const BOOKING = {
  formType: 'booking',
  _honey: '',
  name: 'Анна',
  contact: 'Телефон',
  phone: '+7 (908) 540-38-88',
  workshop: 'Гончарный круг',
  people: '2',
  date: '2027-12-05T12:00',
  comment: 'Хотим впервые',
  personalDataConsent: 'Да',
};

let publicDir;
let main;
let unconfigured;
let limited;
let mainHandler;
const sent = [];
let sendImpl = async () => {};
const maxClient = {
  send: (text) => {
    sent.push(text);
    return sendImpl(text);
  },
  queueDepth: () => 0,
};
const warnings = [];
const logger = { warn: (m) => warnings.push(m), error: () => {}, log: () => {} };

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

before(async () => {
  publicDir = await fs.mkdtemp(path.join(os.tmpdir(), 'uyut-app-test-'));
  await fs.mkdir(path.join(publicDir, 'assets/img'), { recursive: true });
  await fs.mkdir(path.join(publicDir, 'docs'), { recursive: true });
  await fs.mkdir(path.join(publicDir, '.well-known'), { recursive: true });
  await fs.writeFile(path.join(publicDir, 'index.html'), '<!doctype html><title>fixture</title>');
  await fs.writeFile(path.join(publicDir, 'assets/styles.css'), 'body{}');
  await fs.writeFile(path.join(publicDir, 'assets/main.js'), 'void 0;');
  await fs.writeFile(path.join(publicDir, 'assets/img/photo.avif'), 'avif');
  await fs.writeFile(path.join(publicDir, 'docs/README.md'), 'secret docs');
  await fs.writeFile(path.join(publicDir, '.env'), 'MAX_BOT_TOKEN=secret');
  await fs.writeFile(path.join(publicDir, 'secret.log'), 'log');
  await fs.writeFile(path.join(publicDir, '.hidden'), 'hidden');
  await fs.writeFile(path.join(publicDir, '.well-known/test.txt'), 'well-known');

  mainHandler = createHandler({
    config: loadConfig({ PUBLIC_DIR: publicDir, MAX_BOT_TOKEN: 't', MAX_CHAT_ID: '1' }),
    maxClient,
    logger,
    // Лимит сбрасывается между сценариями; сценарии 429 используют
    // отдельные handler'ы (limited и прямые вызовы с injected clock).
    rateLimiter: { check: () => ({ allow: true, retryAfter: 0 }) },
  });
  main = await startServer(mainHandler);
  unconfigured = await startServer(
    createHandler({ config: loadConfig({ PUBLIC_DIR: publicDir }), logger }),
  );
  limited = await startServer(
    createHandler({
      config: loadConfig({ PUBLIC_DIR: publicDir, MAX_BOT_TOKEN: 't', MAX_CHAT_ID: '1' }),
      maxClient,
      logger,
      rateLimiter: { check: () => ({ allow: false, retryAfter: 42 }) },
    }),
  );
});

after(async () => {
  await Promise.all(
    [main, unconfigured, limited].map(({ server }) => new Promise((resolve) => server.close(resolve))),
  );
  await fs.rm(publicDir, { recursive: true, force: true });
});

const post = (base, body, headers = {}) =>
  fetch(`${base}/api/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  });

// --- Статика и заголовки ---

test('GET / и /index.html → 200, защитные заголовки, no-cache', async () => {
  for (const p of ['/', '/index.html']) {
    const res = await fetch(`${main.base}${p}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.equal(res.headers.get('cache-control'), 'no-cache');
    assert.match(await res.text(), /fixture/);
  }
});

test('кэш: css/js immutable, изображения 30 дней', async () => {
  for (const p of ['/assets/styles.css', '/assets/main.js']) {
    const res = await fetch(`${main.base}${p}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  }
  const img = await fetch(`${main.base}/assets/img/photo.avif`);
  assert.equal(img.headers.get('cache-control'), 'public, max-age=2592000');
});

test('несуществующая статика → plain 404; POST /index.html → 405', async () => {
  const missing = await fetch(`${main.base}/missing.html`);
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), '404 Not found');
  const posted = await fetch(`${main.base}/index.html`, { method: 'POST' });
  assert.equal(posted.status, 405);
});

test('deny-list: служебные файлы и каталоги → 404', async () => {
  const denied = [
    '/docs/README.md', '/docs/README.md?x=1', '/tools/tests/test-form.mjs', '/server/app.js',
    '/apps/api/app.js', '/content/workshops.json',
    '/.env', '/.env.example', '/send.php', '/mail-settings.php', '/any.php',
    '/package.json', '/package-lock.json', '/node_modules/sirv/index.js', '/deploy/release.sh',
    '/.git/config', '/secret.log', '/.hidden', '/backup.bak', '/dump.sql', '/site.yml',
    '/.gitignore', '/.htaccess', '/opencode.jsonc', '/README.md',
  ];
  for (const p of denied) {
    const res = await fetch(`${main.base}${p}`);
    assert.equal(res.status, 404, p);
  }
});

test('deny-list: обходы через кодирование и // → 404', async () => {
  const denied = [
    '/%2e%2e/server/app.js', '/server%2fapp.js', '/server%5Capp.js', '/index.html%00',
    '/%252F', '//docs/README.md', '/docs//README.md', '/docs/%2e%2e/.env',
  ];
  for (const p of denied) {
    const res = await fetch(`${main.base}${p}`);
    assert.equal(res.status, 404, p);
  }
});

test('битый % → 400; /.well-known/ разрешён', async () => {
  assert.equal((await fetch(`${main.base}/%zz`)).status, 400);
  assert.equal((await fetch(`${main.base}/%E0%A4%A`)).status, 400);
  const wellKnown = await fetch(`${main.base}/.well-known/test.txt`);
  assert.equal(wellKnown.status, 200);
  assert.equal(await wellKnown.text(), 'well-known');
});

// --- API-маршруты ---

test('/api/health: состав без секретов', async () => {
  const res = await fetch(`${main.base}/api/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, { status: 'ok', maxConfigured: true, queueDepth: 0, activeRequests: 0, draining: false });
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const text = JSON.stringify(body);
  assert.equal(text.includes('secret'), false);
});

test('методы: /api/feedback GET → 405 Allow POST; /api/health POST → 405', async () => {
  const res = await fetch(`${main.base}/api/feedback`);
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'POST');
  assert.deepEqual(await res.json(), { success: false, message: 'Используйте форму на сайте.' });
  const health = await fetch(`${main.base}/api/health`, { method: 'POST' });
  assert.equal(health.status, 405);
  assert.equal(health.headers.get('allow'), 'GET, HEAD');
});

test('неизвестные /api/* → 404 JSON', async () => {
  for (const p of ['/api/unknown', '/api', '/api/']) {
    const res = await fetch(`${main.base}${p}`);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { success: false, message: 'Не найдено.' });
  }
});

// --- Origin ---

test('чужой/битый Origin → 403, свой и отсутствующий → проходят', async () => {
  for (const origin of ['https://evil.example', 'null', 'not-a-url']) {
    const res = await post(main.base, JSON.stringify(BOOKING), { Origin: origin });
    assert.equal(res.status, 403, origin);
    assert.deepEqual(await res.json(), { success: false, message: 'Недопустимый источник заявки.' });
  }
  const own = await post(main.base, JSON.stringify(BOOKING), { Origin: main.base });
  assert.equal(own.status, 200);
});

// --- Тело запроса ---

test('Content-Type text/plain → 415; большой Content-Length → 413', async () => {
  const media = await post(main.base, 'x', { 'Content-Type': 'text/plain' });
  assert.equal(media.status, 415);
  assert.deepEqual(await media.json(), { success: false, message: 'Формат запроса не поддерживается.' });
  const large = await post(main.base, 'x'.repeat(33000));
  assert.equal(large.status, 413);
  assert.deepEqual(await large.json(), { success: false, message: 'Слишком большой запрос.' });
});

test('битый JSON, не-объект и битый UTF-8 → 400', async () => {
  for (const body of ['{', '[1,2]', '"строка"', 'null']) {
    const res = await post(main.base, body);
    assert.equal(res.status, 400, body);
    assert.deepEqual(await res.json(), { success: false, message: 'Некорректные данные формы.' });
  }
  const badUtf = await fetch(`${main.base}/api/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: new Uint8Array([0xff, 0xfe, 0xfd]),
  });
  assert.equal(badUtf.status, 400);
});

// --- Конвейер заявки ---

test('валидная заявка → 200, текст события ушёл в MAX', async () => {
  sent.length = 0;
  const res = await post(main.base, JSON.stringify(BOOKING));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { success: true, message: 'Заявка передана оператору.' });
  assert.equal(sent.length, 1);
  assert.ok(sent[0].startsWith('<b>🎨 Запись на мастер-класс/курс: Гончарный круг</b>'));
  assert.ok(sent[0].includes('Имя: Анна'));
});

test('honeypot → 200 без отправки', async () => {
  sent.length = 0;
  const res = await post(main.base, JSON.stringify({ ...BOOKING, _honey: 'bot' }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).success, true);
  assert.equal(sent.length, 0);
});

test('422: сообщение и field из каталога', async () => {
  const res = await post(main.base, JSON.stringify({ ...BOOKING, name: '' }));
  assert.equal(res.status, 422);
  assert.deepEqual(await res.json(), { success: false, message: 'Укажите имя.', field: 'name' });
});

test('сбой доставки → 503, не ложный успех; секреты не раскрыты', async () => {
  sendImpl = async () => {
    throw new MaxDeliveryError('delivery');
  };
  const res = await post(main.base, JSON.stringify(BOOKING));
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.deepEqual(body, {
    success: false,
    message: 'Не удалось отправить заявку. Позвоните в мастерскую или повторите попытку позже.',
  });
  assert.equal(JSON.stringify(body).includes('delivery'), false);
  sendImpl = async () => {
    throw new MaxNotConfiguredError();
  };
  const notConfigured = await post(main.base, JSON.stringify(BOOKING));
  assert.equal(notConfigured.status, 503);
  assert.equal((await notConfigured.json()).message, 'Отправка заявок пока не настроена. Пожалуйста, позвоните в мастерскую.');
  sendImpl = async () => {};
});

test('без настроенного MAX → 503 и предупреждение в лог', async () => {
  const res = await post(unconfigured.base, JSON.stringify(BOOKING));
  assert.equal(res.status, 503);
  assert.equal((await res.json()).message, 'Отправка заявок пока не настроена. Пожалуйста, позвоните в мастерскую.');
  assert.ok(warnings.some((m) => m.includes('503')));
});

test('form-urlencoded принимается, повторные ключи — последнее значение', async () => {
  sent.length = 0;
  const params = new URLSearchParams({ ...BOOKING, name: 'Первое', name2: '' });
  params.delete('name2');
  params.append('name', 'Анна');
  const res = await fetch(`${main.base}/api/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  assert.equal(res.status, 200);
  assert.ok(sent[0].includes('Имя: Анна'));
});

test('rate limit: 429 + Retry-After', async () => {
  const res = await post(limited.base, JSON.stringify(BOOKING));
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '42');
  assert.deepEqual(await res.json(), {
    success: false,
    message: 'Слишком много заявок. Попробуйте позже или позвоните в мастерскую.',
  });
});

test('drain: заявки 503, статика и health живут', async () => {
  mainHandler.drain(true);
  try {
    const res = await post(main.base, JSON.stringify(BOOKING));
    assert.equal(res.status, 503);
    const staticRes = await fetch(`${main.base}/`);
    assert.equal(staticRes.status, 200);
    const health = await (await fetch(`${main.base}/api/health`)).json();
    assert.equal(health.draining, true);
    assert.equal(health.activeRequests, 0);
  } finally {
    mainHandler.drain(false);
  }
});

// --- Прямые вызовы handler: лимит по умолчанию, proxy, production Origin ---

function mockReq({ method = 'POST', url = '/api/feedback', headers = {}, body = '', remoteAddress = '127.0.0.1' } = {}) {
  const req = Readable.from(body ? [Buffer.from(body)] : []);
  req.method = method;
  req.url = url;
  req.headers = { 'content-type': 'application/json', ...headers };
  req.socket = { remoteAddress };
  return req;
}

class MockRes extends EventEmitter {
  constructor() {
    super();
    this.statusCode = 200;
    this.headers = {};
    this.headersSent = false;
    this.writableEnded = false;
    this.destroyed = false;
    this.body = '';
  }
  setHeader(name, value) {
    this.headers[name.toLowerCase()] = value;
  }
  writeHead(status, headers = {}) {
    this.statusCode = status;
    this.headersSent = true;
    for (const [name, value] of Object.entries(headers)) this.headers[name.toLowerCase()] = value;
    return this;
  }
  end(chunk) {
    if (chunk) this.body += chunk;
    this.writableEnded = true;
    this.emit('finish');
    this.emit('close');
  }
}

const directConfig = (overrides = {}) =>
  loadConfig({ PUBLIC_DIR: publicDir, MAX_BOT_TOKEN: 't', MAX_CHAT_ID: '1', ...overrides });
const directMax = { send: async () => {}, queueDepth: () => 0 };

test('лимит по умолчанию: 20 заявок проходят, 21-я → 429', async () => {
  const fixedNow = Date.UTC(2026, 10, 29, 12, 0, 0);
  const handler = createHandler({ config: directConfig(), maxClient: directMax, now: () => fixedNow, logger });
  for (let i = 0; i < 20; i += 1) {
    const res = new MockRes();
    await handler(mockReq({ body: JSON.stringify(BOOKING) }), res);
    assert.equal(res.statusCode, 200, `заявка ${i + 1}`);
  }
  const res = new MockRes();
  await handler(mockReq({ body: JSON.stringify(BOOKING) }), res);
  assert.equal(res.statusCode, 429);
  assert.ok(Number(res.headers['retry-after']) >= 1);
});

test('createRateLimiter: окно скользит, retryAfter > 0', () => {
  let t = 0;
  const limiter = createRateLimiter({ max: 2, windowMs: 600000, now: () => t });
  assert.equal(limiter.check('ip').allow, true);
  assert.equal(limiter.check('ip').allow, true);
  const denied = limiter.check('ip');
  assert.equal(denied.allow, false);
  assert.equal(denied.retryAfter, 600);
  assert.equal(limiter.check('other').allow, true);
  t = 600001;
  assert.equal(limiter.check('ip').allow, true);
});

test('TRUST_PROXY=1: ключ по X-Forwarded-For; без него — по socket', async () => {
  const proxied = createHandler({
    config: directConfig({ TRUST_PROXY: '1', RATE_LIMIT_MAX: '1' }),
    maxClient: directMax,
    logger,
  });
  const first = new MockRes();
  await proxied(mockReq({ body: JSON.stringify(BOOKING), headers: { 'x-forwarded-for': '1.1.1.1' } }), first);
  assert.equal(first.statusCode, 200);
  const second = new MockRes();
  await proxied(mockReq({ body: JSON.stringify(BOOKING), headers: { 'x-forwarded-for': '2.2.2.2' } }), second);
  assert.equal(second.statusCode, 200);
  const third = new MockRes();
  await proxied(mockReq({ body: JSON.stringify(BOOKING), headers: { 'x-forwarded-for': '1.1.1.1' } }), third);
  assert.equal(third.statusCode, 429);

  const direct = createHandler({ config: directConfig({ RATE_LIMIT_MAX: '1' }), maxClient: directMax, logger });
  const a = new MockRes();
  await direct(mockReq({ body: JSON.stringify(BOOKING), headers: { 'x-forwarded-for': '1.1.1.1' } }), a);
  assert.equal(a.statusCode, 200);
  const b = new MockRes();
  await direct(mockReq({ body: JSON.stringify(BOOKING), headers: { 'x-forwarded-for': '2.2.2.2' } }), b);
  assert.equal(b.statusCode, 429);
});

test('production Origin: только точное совпадение со SITE_ORIGIN', async () => {
  const handler = createHandler({
    config: directConfig({ NODE_ENV: 'production', SITE_ORIGIN: 'https://uyutengels.ru' }),
    maxClient: directMax,
    logger,
  });
  const cases = [
    ['https://uyutengels.ru', 200],
    ['https://uyutengels.ru/', 200],
    ['http://uyutengels.ru', 403],
    ['https://evil.example', 403],
    ['https://www.uyutengels.ru', 403],
    ['null', 403],
    [undefined, 200],
  ];
  for (const [origin, status] of cases) {
    const res = new MockRes();
    const headers = origin === undefined ? {} : { origin };
    await handler(mockReq({ body: JSON.stringify(BOOKING), headers }), res);
    assert.equal(res.statusCode, status, String(origin));
  }
});

test('стриминговый лимит тела: 40 КБ без Content-Length → 413', async () => {
  const handler = createHandler({ config: directConfig(), maxClient: directMax, logger });
  const res = new MockRes();
  await handler(mockReq({ body: 'x'.repeat(40000) }), res);
  assert.equal(res.statusCode, 413);
});

// --- Матрица сценариев ---

test('HEAD /api/health → 200 без тела', async () => {
  const res = await fetch(`${main.base}/api/health`, { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.equal((await res.text()).length, 0);
});

test('activeRequests: во время медленной заявки 1, в покое 0; health не считается', async () => {
  let release;
  sendImpl = () => new Promise((resolve) => (release = resolve));
  const pending = post(main.base, JSON.stringify(BOOKING));
  let during;
  for (let i = 0; i < 50; i += 1) {
    during = await (await fetch(`${main.base}/api/health`)).json();
    if (during.activeRequests === 1) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(during.activeRequests, 1);
  release();
  assert.equal((await pending).status, 200);
  const idle = await (await fetch(`${main.base}/api/health`)).json();
  assert.equal(idle.activeRequests, 0);
  sendImpl = async () => {};
});

test('чужие media type → 415', async () => {
  for (const type of ['application/json-patch+json', 'multipart/form-data; boundary=x']) {
    const res = await post(main.base, 'x', { 'Content-Type': type });
    assert.equal(res.status, 415, type);
    assert.deepEqual(await res.json(), { success: false, message: 'Формат запроса не поддерживается.' });
  }
});

test('chunked-тело >32 КБ по реальному HTTP → 413 с точным текстом', async () => {
  const result = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: new URL(main.base).port,
        path: '/api/feedback',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on('error', reject);
    req.write('x'.repeat(40000));
    req.end();
  });
  assert.equal(result.status, 413);
  assert.deepEqual(JSON.parse(result.body), { success: false, message: 'Слишком большой запрос.' });
});

test('honeypot без formType → 200, MAX не вызван', async () => {
  sent.length = 0;
  const res = await post(main.base, JSON.stringify({ _honey: 'bot' }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).success, true);
  assert.equal(sent.length, 0);
});

test('валидные event и certificate → 200, ровно один вызов MAX со своими строками', async () => {
  sent.length = 0;
  const event = {
    formType: 'event', name: 'Пётр', contact: 'Телефон', phone: '89085403888',
    format: 'Корпоратив', guests: '10', eventDate: '2027-12-05', place: 'Кафе', personalDataConsent: 'Да',
  };
  assert.equal((await post(main.base, JSON.stringify(event))).status, 200);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].startsWith('<b>🎉 Заявка на мероприятие: Корпоратив</b>'));
  assert.equal(sent[0].includes('Мастер-класс'), false);
  const cert = {
    formType: 'certificate', name: 'Анна', contact: 'Телефон', phone: '89085403888',
    sum: '5000', personalDataConsent: 'Да',
  };
  assert.equal((await post(main.base, JSON.stringify(cert))).status, 200);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].startsWith('<b>🎁 Заявка на подарочный сертификат: 5000 ₽</b>'));
  assert.equal(sent[1].includes('Формат мероприятия'), false);
});

test('неизвестная ошибка → 500 JSON без трейса и деталей', async () => {
  sendImpl = async () => {
    throw new Error('secret internal details');
  };
  const res = await post(main.base, JSON.stringify(BOOKING));
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.deepEqual(body, { success: false, message: 'Внутренняя ошибка. Позвоните в мастерскую.' });
  assert.equal(JSON.stringify(body).includes('secret'), false);
  assert.equal('stack' in body, false);
  sendImpl = async () => {};
});

test('нет ключа stored; field только у 422', async () => {
  const ok = await (await post(main.base, JSON.stringify(BOOKING))).json();
  assert.equal('stored' in ok, false);
  assert.equal('field' in ok, false);
  const bad = await (await post(main.base, JSON.stringify({ ...BOOKING, name: '' }))).json();
  assert.equal(bad.field, 'name');
  sendImpl = async () => {
    throw new MaxDeliveryError('delivery');
  };
  const fail = await (await post(main.base, JSON.stringify(BOOKING))).json();
  assert.equal('stored' in fail, false);
  assert.equal('field' in fail, false);
  sendImpl = async () => {};
});

test('SITE_ORIGIN с trailing slash не ломает Origin', async () => {
  const handler = createHandler({
    config: directConfig({ NODE_ENV: 'production', SITE_ORIGIN: 'https://uyutengels.ru/' }),
    maxClient: directMax,
    logger,
  });
  const res = new MockRes();
  await handler(mockReq({ body: JSON.stringify(BOOKING), headers: { origin: 'https://uyutengels.ru' } }), res);
  assert.equal(res.statusCode, 200);
});