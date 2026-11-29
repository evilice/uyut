// Bootstrap сервера (B1/B3): конфиг → MAX-клиент → handler → HTTP.
// SIGUSR2 — drain для blue-green (B9); SIGTERM/SIGINT — graceful shutdown.
import http from 'node:http';
import { loadConfig } from './config.js';
import { createMaxClient } from './max.js';
import { createHandler } from './app.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`Ошибка конфигурации: ${err.message}`);
  process.exit(1);
}

const maxClient = createMaxClient(config);
const handler = createHandler({ config, maxClient });
const server = http.createServer(handler);

server.listen(config.port, config.host, () => {
  console.log(`UYUT listening on http://${config.host}:${config.port}, MAX configured: ${config.maxConfigured ? 'yes' : 'no'}`);
});

// Blue-green: новые заявки получают 503, статика продолжает работать,
// очередь MAX отклоняется. Переключение upstream — после drain (B9).
process.on('SIGUSR2', () => {
  console.log('SIGUSR2: drain — новые заявки отклоняются, статика работает.');
  handler.drain(true);
  maxClient.close();
});

function shutdown(signal) {
  console.log(`${signal}: останавливаю сервер.`);
  handler.drain(true);
  server.close(() => process.exit(0));
  server.closeIdleConnections();
  // Очередь отклоняется; активный fetch не отменяем — даём завершиться/таймауту.
  maxClient.close();
  setTimeout(() => process.exit(1), config.maxRequestTimeoutMs + 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (err) => {
  console.error(`unhandledRejection: ${err?.name || 'unknown'}`);
});