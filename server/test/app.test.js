// Проверки каркаса API (B1/B2): без настроенного MAX сервер стартует,
// /api/feedback отвечает 503 фиксированным текстом; статика и health работают.
// Тесты не импортируют server/index.js — только app.js и config.js.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHandler } from '../app.js';
import { loadConfig } from '../config.js';

let publicDir;
let unconfigured;
let configured;
const warnings = [];
const errors = [];
const logger = {
  warn: (msg) => warnings.push(msg),
  error: (err) => errors.push(err),
};

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

before(async () => {
  publicDir = await fs.mkdtemp(path.join(os.tmpdir(), 'uyut-app-test-'));
  await fs.writeFile(path.join(publicDir, 'index.html'), '<!doctype html><title>fixture</title>');
  unconfigured = await startServer(
    createHandler({ config: loadConfig({ PUBLIC_DIR: publicDir }), logger }),
  );
  configured = await startServer(
    createHandler({
      config: loadConfig({ PUBLIC_DIR: publicDir, MAX_BOT_TOKEN: 't', MAX_CHAT_ID: '1' }),
      maxClient: {},
      logger,
    }),
  );
});

after(async () => {
  await Promise.all(
    [unconfigured, configured].map(
      ({ server }) => new Promise((resolve) => server.close(resolve)),
    ),
  );
  await fs.rm(publicDir, { recursive: true, force: true });
});

test('без MAX — предупреждение в лог при создании handler, без секретов', () => {
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /503/);
  assert.doesNotMatch(warnings[0], /test-token/);
});

test('POST /api/feedback без настройки MAX → 503 с текстом контракта', async () => {
  const res = await fetch(`${unconfigured.base}/api/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 503);
  assert.match(res.headers.get('content-type'), /application\/json/);
  assert.deepEqual(await res.json(), {
    success: false,
    message: 'Отправка заявок пока не настроена. Пожалуйста, позвоните в мастерскую.',
  });
});

test('GET /api/health → 200 JSON', async () => {
  const res = await fetch(`${unconfigured.base}/api/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok' });
});

test('статика отдаётся из publicDir', async () => {
  const res = await fetch(`${unconfigured.base}/`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /fixture/);
});

test('неизвестный /api/* → 404 JSON', async () => {
  const res = await fetch(`${unconfigured.base}/api/unknown`);
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { success: false, message: 'Не найдено.' });
});

test('GET /api/feedback → 405 JSON', async () => {
  const res = await fetch(`${unconfigured.base}/api/feedback`);
  assert.equal(res.status, 405);
  assert.deepEqual(await res.json(), { success: false, message: 'Используйте форму на сайте.' });
});

test('до B3–B6 настроенный MAX не даёт ложного успеха: 500 JSON и лог', async () => {
  const res = await fetch(`${configured.base}/api/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), {
    success: false,
    message: 'Внутренняя ошибка. Позвоните в мастерскую.',
  });
  assert.ok(errors.length >= 1);
});