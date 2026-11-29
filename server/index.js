// Bootstrap сервера (B1): конфиг → MAX-клиент → handler → HTTP.
// Graceful shutdown и blue/green-drain будут расширены в B9.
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
const server = http.createServer(createHandler({ config, maxClient }));

server.listen(config.port, config.host, () => {
  console.log(`Сервер запущен: http://${config.host}:${config.port} (${config.nodeEnv}).`);
});

function shutdown(signal) {
  console.log(`${signal}: останавливаю сервер.`);
  server.close(() => process.exit(0));
  server.closeIdleConnections();
  // Зависшие соединения не держим дольше 10 с.
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));