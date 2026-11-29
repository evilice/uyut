// Разовые команды MAX: check / chat-id / send-test (каркас B1; детали — B6.7–B6.9).
// Запуск: npm run max:check | max:chat-id | max:send-test (нужен .env).

const COMMANDS = new Set(['check', 'chat-id', 'send-test']);
const command = process.argv[2];

if (!COMMANDS.has(command)) {
  console.error('Использование: node server/max-cli.js <check|chat-id|send-test> [--chat-id <id>]');
  process.exit(1);
}

// TODO(B6.7–B6.9):
// check [--chat-id <id>] → GET /me + GET /chats/{id}/members/me (is_admin/write);
// chat-id → GET /updates?timeout=90 с marker и types=bot_added;
// send-test [--chat-id <id>] → фиксированное сообщение в канал.
console.error(`Команда «${command}» будет реализована в B6.`);
process.exit(1);