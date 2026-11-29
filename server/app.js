// HTTP-обработчик: статика из config.publicDir + JSON API (каркас B1).
// Полные правила HTTP и безопасности (Origin, лимит тела, deny-list, кэш) — B3;
// валидация payload — B4; текст события — B5; отправка в MAX — B6; лимит IP — B7.
// Ответы API — всегда JSON с фиксированными текстами контракта §0.3.
import sirv from 'sirv';

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

// now/rateLimiter/maxClient — seam'ы для тестов и следующих задач (B3/B7).
export function createHandler({ config, maxClient, logger = console, now = Date.now, rateLimiter } = {}) {
  const serveStatic = sirv(config.publicDir);

  if (!config.maxConfigured) {
    // Без токена/чата сервер стартует, но заявки не принимаются (B2.2).
    logger.warn('MAX не настроен (MAX_BOT_TOKEN/MAX_CHAT_ID): POST /api/feedback отвечает 503.');
  }

  return function handler(req, res) {
    try {
      const path = new URL(req.url, 'http://localhost').pathname;

      if (path === '/api/health') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return sendJson(res, 405, { success: false, message: 'Используйте форму на сайте.' });
        }
        return sendJson(res, 200, { status: 'ok' });
      }

      if (path === '/api/feedback') {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { success: false, message: 'Используйте форму на сайте.' });
        }
        if (!config.maxConfigured) {
          return sendJson(res, 503, {
            success: false,
            message: 'Отправка заявок пока не настроена. Пожалуйста, позвоните в мастерскую.',
          });
        }
        // TODO(B3–B6): rate limit, Origin, парсинг тела, validatePayload,
        // renderMaxMessage, maxClient.send. До реализации — честный 500, не успех.
        throw new Error('Конвейер заявки ещё не реализован (B3–B6).');
      }

      if (path.startsWith('/api/')) {
        return sendJson(res, 404, { success: false, message: 'Не найдено.' });
      }

      return serveStatic(req, res);
    } catch (err) {
      logger.error(err);
      return sendJson(res, 500, { success: false, message: 'Внутренняя ошибка. Позвоните в мастерскую.' });
    }
  };
}