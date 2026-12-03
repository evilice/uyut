// Разовые команды MAX: check / chat-id / send-test.
// Запуск: npm run max:check | max:chat-id | max:send-test (нужен .env).
// Токен и chat id не печатаются; chat_id/marker извлекаются regex по сырому
// тексту — int64 нельзя пропускать через JSON.parse.
import { loadConfig } from './config.js';
import { createMaxClient, MAX_API_BASE } from '../../packages/max/src/client.js';

const COMMANDS = new Set(['check', 'chat-id', 'send-test']);
const args = process.argv.slice(2);
const command = args[0];

if (!COMMANDS.has(command)) {
  console.error('Использование: node apps/api/max-cli.js <check|chat-id|send-test> [--chat-id <id>]');
  process.exit(1);
}

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`Ошибка конфигурации: ${err.message}`);
  process.exit(1);
}

let chatIdOverride = '';
const flagIndex = args.indexOf('--chat-id');
if (flagIndex !== -1) {
  chatIdOverride = String(args[flagIndex + 1] ?? '').trim();
  const valid = /^-?\d{1,19}$/.test(chatIdOverride);
  let inRange = false;
  if (valid) {
    const value = BigInt(chatIdOverride);
    inRange = value >= -(2n ** 63n) && value <= 2n ** 63n - 1n;
  }
  if (!valid || !inRange) {
    console.error('--chat-id: ожидается целое число int64.');
    process.exit(1);
  }
}

async function apiGet(path, { timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${MAX_API_BASE}${path}`, {
      headers: { Authorization: config.maxToken },
      signal: controller.signal,
    });
    // Тело читается всегда, чтобы не течь сокетами.
    const text = await res.text();
    return { status: res.status, text };
  } catch {
    console.error(
      controller.signal.aborted
        ? 'Таймаут запроса к MAX.'
        : 'Сетевая ошибка к MAX. Проверьте NODE_EXTRA_CA_CERTS (CA Минцифры).',
    );
    process.exit(1);
  } finally {
    clearTimeout(timer);
  }
}

function failApi(res, hint) {
  const code = /"code"\s*:\s*"?([\w.-]+)"?/.exec(res.text)?.[1] ?? '-';
  console.error(`MAX вернул ${res.status} (code=${code}). ${hint}`);
  process.exit(1);
}

async function runCheck() {
  if (!config.maxToken) {
    console.error('MAX не настроен: задайте MAX_BOT_TOKEN в .env.');
    process.exit(1);
  }
  const me = await apiGet('/me');
  if (me.status === 401) failApi(me, 'Проверьте MAX_BOT_TOKEN.');
  if (me.status !== 200) failApi(me, 'Не удалось получить профиль бота.');
  const profile = JSON.parse(me.text);
  console.log(`Бот: name=${profile.name ?? '-'} username=${profile.username ?? '-'}`);

  const chatId = chatIdOverride || config.maxChatId;
  if (!chatId) {
    console.log('MAX_CHAT_ID не задан — проверен только /me.');
    return;
  }
  const member = await apiGet(`/chats/${encodeURIComponent(chatId)}/members/me`);
  if (member.status === 401) failApi(member, 'Проверьте MAX_BOT_TOKEN.');
  if (member.status === 404) failApi(member, 'Чат не найден: проверьте MAX_CHAT_ID.');
  if (member.status === 403) failApi(member, 'Нет доступа: бот не администратор канала?');
  if (member.status !== 200) failApi(member, 'Не удалось проверить членство в канале.');
  const parsed = JSON.parse(member.text);
  const record = Array.isArray(parsed) ? parsed[0] : parsed;
  const isAdmin = record?.is_admin === true;
  const permissions = Array.isArray(record?.permissions) ? record.permissions : [];
  // В старом API право публикации называлось post_edit_delete_message.
  const canWrite = permissions.includes('write') || permissions.includes('post_edit_delete_message');
  console.log(`Канал: is_admin=${isAdmin} permissions=${permissions.join(',') || '-'}`);
  if (!isAdmin || !canWrite) {
    console.error('Бот должен быть администратором канала с правом публикации (иначе 403).');
    process.exit(1);
  }
  console.log('MAX настроен корректно.');
}

async function runSendTest() {
  const chatId = chatIdOverride || config.maxChatId;
  const client = createMaxClient({
    ...config,
    maxChatId: chatId,
    maxConfigured: Boolean(config.maxToken && chatId),
  });
  try {
    await client.send('Проверка связи УЮТ');
    console.log('Тестовое сообщение отправлено в канал.');
  } catch (err) {
    if (err.name === 'MaxNotConfiguredError') {
      console.error('MAX не настроен: задайте MAX_BOT_TOKEN и MAX_CHAT_ID (или --chat-id).');
    } else {
      console.error(`Не удалось отправить: code=${err.code ?? 'unknown'}. См. max:check.`);
    }
    process.exit(1);
  }
}

async function runChatId() {
  if (!config.maxToken) {
    console.error('MAX не настроен: задайте MAX_BOT_TOKEN в .env.');
    process.exit(1);
  }
  // При настроенном webhook long polling недоступен.
  const subs = await apiGet('/subscriptions');
  if (subs.status === 200) {
    const parsed = JSON.parse(subs.text);
    const list = Array.isArray(parsed) ? parsed : (parsed?.subscriptions ?? []);
    if (list.length > 0) {
      console.error('Настроен webhook: long polling недоступен. Удалите подписку или используйте webhook.');
      process.exit(1);
    }
  }
  console.log('Жду bot_added… Добавьте бота администратором в канал. Ctrl+C — выход.');
  let marker = '';
  const deadline = Date.now() + 200000;
  while (Date.now() < deadline) {
    const query = `/updates?timeout=90&types=bot_added${marker ? `&marker=${marker}` : ''}`;
    const res = await apiGet(query, { timeoutMs: 100000 });
    if (res.status !== 200) failApi(res, 'Не удалось получить обновления.');
    const markerMatch = /"marker"\s*:\s*(-?\d+)/.exec(res.text);
    if (markerMatch) marker = markerMatch[1];
    // Все chat_id — строкой из сырого текста (int64 не переживает JSON.parse).
    const found = [];
    const re = /"chat_id"\s*:\s*(-?\d+)/g;
    let match;
    while ((match = re.exec(res.text)) !== null) {
      const tail = res.text.slice(match.index, match.index + 400);
      const channel = /"is_channel"\s*:\s*(true|false)/.exec(tail);
      found.push({ chatId: match[1], isChannel: channel ? channel[1] === 'true' : null });
    }
    if (found.length > 0) {
      for (const item of found) {
        console.log(`bot_added: chat_id=${item.chatId} is_channel=${item.isChannel}`);
      }
      console.log('Для канала руководителя используйте is_channel: true. Пропишите MAX_CHAT_ID в .env.');
      return;
    }
  }
  console.error(
    'bot_added не пришёл. Если бот уже добавлен: удалите бота из канала и добавьте заново администратором, либо используйте webhook.',
  );
  process.exit(2);
}

const runners = { check: runCheck, 'chat-id': runChatId, 'send-test': runSendTest };
try {
  await runners[command]();
} catch (err) {
  console.error(`Ошибка команды: ${err?.name || 'unknown'}.`);
  process.exit(1);
}