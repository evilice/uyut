// Проверки статики B8.7: кэш, deny-list (включая обходы), well-known,
// HEAD/POST, security headers. Режимы nodeEnv: test и production.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHandler } from '../app.js';
import { loadConfig } from '../config.js';

let publicDir;
let dev;
let prod;

const FILES = {
  'index.html': '<!doctype html><title>fixture</title>',
  'assets/styles.css': 'body{}',
  'assets/main.js': 'void 0;',
  'assets/img/photo.avif': 'avif',
  'docs/README.md': 'docs',
  'tools/test.mjs': 'tools',
  'server/app.js': 'server',
  'node_modules/pkg/index.js': 'pkg',
  'deploy/uyut.env.example': 'deploy',
  'deploy/uyut-api@.service': 'service',
  '.env': 'MAX_BOT_TOKEN=secret',
  '.env.production': 'MAX_BOT_TOKEN=secret',
  '.gitignore': 'ignore',
  '.htaccess': 'deny',
  '.well-known/security.txt': 'contact: mailto:security@example.org',
  'package.json': '{}',
  'package-lock.json': '{}',
  'opencode.jsonc': '{}',
  'README.md': 'readme',
  'send.php': '<?php',
  'mail-settings.php': '<?php',
  'ИНСТРУКЦИЯ_REG_RU.txt': 'instr',
  'error.log': 'log',
  'backup.bak': 'bak',
  'old.orig': 'orig',
  'save.save': 'save',
  'swap.swp': 'swp',
  'dump.sql': 'sql',
  'local.ini': 'ini',
  'app.conf': 'conf',
  'script.sh': 'sh',
};

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

before(async () => {
  publicDir = await fs.mkdtemp(path.join(os.tmpdir(), 'uyut-static-test-'));
  for (const [name, content] of Object.entries(FILES)) {
    const file = path.join(publicDir, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  const silent = { warn: () => {}, error: () => {}, log: () => {} };
  dev = await startServer(
    createHandler({ config: loadConfig({ PUBLIC_DIR: publicDir, NODE_ENV: 'test' }), logger: silent }),
  );
  prod = await startServer(
    createHandler({
      config: loadConfig({
        PUBLIC_DIR: publicDir,
        NODE_ENV: 'production',
        SITE_ORIGIN: 'https://uyutengels.ru',
      }),
      logger: silent,
    }),
  );
});

after(async () => {
  await Promise.all([dev, prod].map(({ server }) => new Promise((resolve) => server.close(resolve))));
  await fs.rm(publicDir, { recursive: true, force: true });
});

test('GET / и /index.html → 200 в обоих режимах', async () => {
  for (const { base } of [dev, prod]) {
    for (const p of ['/', '/index.html']) {
      const res = await fetch(`${base}${p}`);
      assert.equal(res.status, 200);
      assert.match(await res.text(), /fixture/);
    }
  }
});

test('production-кэш: CSS ?v=15 immutable, картинка 30 дней, HTML no-cache', async () => {
  const css = await fetch(`${prod.base}/assets/styles.css?v=15`);
  assert.equal(css.status, 200);
  assert.equal(css.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  const js = await fetch(`${prod.base}/assets/main.js?v=15`);
  assert.equal(js.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  const img = await fetch(`${prod.base}/assets/img/photo.avif`);
  assert.equal(img.headers.get('cache-control'), 'public, max-age=2592000');
  const html = await fetch(`${prod.base}/index.html`);
  assert.equal(html.headers.get('cache-control'), 'no-cache');
});

const DENIED = [
  '/docs/README.md', '/tools/test.mjs', '/server/app.js', '/node_modules/pkg/index.js',
  '/deploy/uyut.env.example', '/deploy/uyut-api@.service', '/.env', '/.env.production',
  '/.gitignore', '/.htaccess', '/package.json', '/package-lock.json', '/opencode.jsonc',
  '/README.md', '/send.php', '/mail-settings.php', '/ИНСТРУКЦИЯ_REG_RU.txt',
  '/error.log', '/backup.bak', '/old.orig', '/save.save', '/swap.swp', '/dump.sql',
  '/local.ini', '/app.conf', '/script.sh',
];

test('deny-list: все служебные файлы → 404, включая ?x=1 и HEAD', async () => {
  for (const p of DENIED) {
    for (const variant of [p, `${p}?x=1`]) {
      const res = await fetch(`${dev.base}${variant}`);
      assert.equal(res.status, 404, variant);
    }
    const head = await fetch(`${dev.base}${p}`, { method: 'HEAD' });
    assert.equal(head.status, 404, `HEAD ${p}`);
  }
});

test('deny-list: обходы через кодирование → 404', async () => {
  const bypasses = [
    '/%2e%2e/docs/README.md', '/docs/%2e%2e/.env', '/%252F', '//docs/README.md',
    '/docs%5CREADME.md', '/docs/README.md%00', '/%64ocs/README.md', '/docs%2FREADME.md',
    '/docs//README.md', '/server%2fapp.js',
  ];
  for (const p of bypasses) {
    const res = await fetch(`${dev.base}${p}`);
    assert.equal(res.status, 404, p);
  }
});

test('/.well-known/security.txt → 200 (исключение dot-сегментов)', async () => {
  const res = await fetch(`${dev.base}/.well-known/security.txt`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /security@example.org/);
});

test('битый % и невалидный UTF-8 в пути → 400', async () => {
  for (const p of ['/%zz', '/%E0%A4%A', '/%FF']) {
    const res = await fetch(`${dev.base}${p}`);
    assert.equal(res.status, 400, p);
  }
});

test('GET /api/unknown → 404 JSON даже в static-режиме', async () => {
  const res = await fetch(`${dev.base}/api/unknown`);
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { success: false, message: 'Не найдено.' });
});

test('POST /mail-settings.php и /index.html → 405, файл не отдаётся', async () => {
  for (const p of ['/mail-settings.php', '/index.html']) {
    const res = await fetch(`${dev.base}${p}`, { method: 'POST' });
    assert.equal(res.status, 405, p);
    assert.equal((await res.text()).includes('<?php'), false);
  }
});

test('HEAD / → 200 без тела; /assets/nope.png → plain 404', async () => {
  const head = await fetch(`${dev.base}/`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal((await head.text()).length, 0);
  const missing = await fetch(`${dev.base}/assets/nope.png`);
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), '404 Not found');
});

test('security headers на всех ответах', async () => {
  for (const p of ['/', '/.env', '/api/unknown', '/missing.png']) {
    const res = await fetch(`${dev.base}${p}`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', p);
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin', p);
  }
});