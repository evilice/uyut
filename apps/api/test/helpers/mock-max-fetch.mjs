// Подмена global fetch для тестов max-cli (без реального MAX и без .env).
// Запуск: node --import apps/api/test/helpers/mock-max-fetch.mjs apps/api/max-cli.js …
// Сценарий — MOCK_MAX_SCENARIO; запрошенные URLs пишутся в MOCK_MAX_URL_LOG.
import fs from 'node:fs';

const scenario = process.env.MOCK_MAX_SCENARIO || '';
const urlLog = process.env.MOCK_MAX_URL_LOG;
let updatesCalls = 0;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const raw = (text, status = 200) => new Response(text, { status });

globalThis.fetch = async (url) => {
  const u = String(url);
  if (urlLog) fs.appendFileSync(urlLog, `${u}\n`);
  if (u.includes('/subscriptions')) {
    return scenario === 'webhook'
      ? json([{ url: 'https://example.org/hook', update_types: ['message_created'] }])
      : json([]);
  }
  if (u.includes('/updates')) {
    updatesCalls += 1;
    // int64 намеренно в сыром тексте: JSON.parse потерял бы точность.
    if (scenario === 'chat-id') {
      return raw('{"updates":[{"update_type":"bot_added","chat_id":-9223372036854775808,"is_channel":true}],"marker":9223372036854775807}');
    }
    if (scenario === 'chat-id-group') {
      return raw('{"updates":[{"update_type":"bot_added","chat_id":-123456789,"is_channel":false}]}');
    }
    if (scenario === 'chat-id-marker') {
      if (updatesCalls === 1) return raw('{"updates":[],"marker":9223372036854775807}');
      return raw('{"updates":[{"update_type":"bot_added","chat_id":-777,"is_channel":true}]}');
    }
    return raw('{"updates":[]}');
  }
  if (u.includes('/messages')) return json({ success: true });
  if (u.includes('/members/me')) return json({ is_admin: true, permissions: ['write', 'read_all_messages'] });
  if (u.endsWith('/me')) return json({ name: 'Студия УЮТ', username: 'test_bot' });
  return json({}, 404);
};