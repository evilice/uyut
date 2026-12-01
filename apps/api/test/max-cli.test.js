// Проверки CLI: int64 без потери точности, marker, is_channel,
// webhook-инструкция, секреты не печатаются, npm-скрипты зарегистрированы.
// CLI запускается в дочернем процессе с подменой fetch (helpers/mock-max-fetch.mjs),
// без реального MAX и без чтения .env.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const helper = path.join(root, 'apps/api/test/helpers/mock-max-fetch.mjs');
const cli = path.join(root, 'apps/api/max-cli.js');
const TOKEN = 'test-token-secret';

async function runCli(args, scenario, { chatId = '-123', token = TOKEN, urlLog } = {}) {
  const env = {
    ...process.env,
    NODE_ENV: 'development',
    MAX_BOT_TOKEN: token,
    MAX_CHAT_ID: chatId,
    MOCK_MAX_SCENARIO: scenario,
  };
  if (urlLog) env.MOCK_MAX_URL_LOG = urlLog;
  try {
    const { stdout, stderr } = await exec(process.execPath, ['--import', helper, cli, ...args], {
      env,
      cwd: root,
      timeout: 15000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

test('chat-id: int64 извлекается строкой без потери точности, is_channel=true печатается', async () => {
  const { code, stdout } = await runCli(['chat-id'], 'chat-id');
  assert.equal(code, 0);
  assert.ok(stdout.includes('chat_id=-9223372036854775808'), stdout);
  assert.ok(stdout.includes('is_channel=true'), stdout);
  assert.equal(stdout.includes('-9223372036854775800'), false); // округления JSON.parse нет
});

test('chat-id: marker int64 передаётся строкой в следующий запрос', async () => {
  const urlLog = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'uyut-cli-')), 'urls.log');
  const { code, stdout } = await runCli(['chat-id'], 'chat-id-marker', { urlLog });
  assert.equal(code, 0);
  assert.ok(stdout.includes('chat_id=-777'));
  const urls = (await fs.readFile(urlLog, 'utf8')).trim().split('\n');
  const updates = urls.filter((u) => u.includes('/updates'));
  assert.equal(updates.length, 2);
  assert.ok(updates[1].includes('marker=9223372036854775807'), updates[1]);
});

test('chat-id: is_channel=false печатается как false (не канал)', async () => {
  const { code, stdout } = await runCli(['chat-id'], 'chat-id-group');
  assert.equal(code, 0);
  assert.ok(stdout.includes('chat_id=-123456789'));
  assert.ok(stdout.includes('is_channel=false'));
});

test('chat-id: настроенный webhook → понятная инструкция, exit 1', async () => {
  const { code, stderr } = await runCli(['chat-id'], 'webhook');
  assert.equal(code, 1);
  assert.match(stderr, /webhook/i);
});

test('send-test: сообщение отправлено, токен не печатается', async () => {
  const { code, stdout, stderr } = await runCli(['send-test'], 'send-test');
  assert.equal(code, 0);
  assert.match(stdout, /отправлено/);
  assert.equal(stdout.includes(TOKEN), false);
  assert.equal(stderr.includes(TOKEN), false);
});

test('check: профиль и админка канала, токен не печатается', async () => {
  const { code, stdout, stderr } = await runCli(['check'], 'check');
  assert.equal(code, 0);
  assert.ok(stdout.includes('is_admin=true'));
  assert.ok(stdout.includes('write'));
  assert.equal(stdout.includes(TOKEN), false);
  assert.equal(stderr.includes(TOKEN), false);
});

test('без токена → понятная ошибка, exit 1', async () => {
  const { code, stderr } = await runCli(['check'], 'check', { token: '' });
  assert.equal(code, 1);
  assert.match(stderr, /MAX не настроен/);
});

test('npm-скрипты max:* зарегистрированы', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  for (const command of ['check', 'chat-id', 'send-test']) {
    assert.ok(pkg.scripts[`max:${command}`].includes(`max-cli.js ${command}`), `max:${command}`);
  }
});