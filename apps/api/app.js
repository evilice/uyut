// HTTP-обработчик: маршруты, статика, безопасность, конвейер заявки.
// Rate limit по IP включён по умолчанию. Ответы API — всегда JSON
// с фиксированными текстами (docs/backend.md); клиенту не отдаются err.message,
// токен, chat id и ответ MAX. В лог — только класс/код, без PII.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import sirv from 'sirv';
import { DatabaseError } from '../../packages/core/src/db/errors.js';
import { RequestContractError } from '../../packages/core/src/domain/request-contract.js';
import { renderPrometheus } from '../../packages/core/src/services/metrics.js';
import { RequestServiceError } from '../../packages/core/src/services/requests.js';
import { validatePayload, ValidationError } from './validate.js';

const MSG = {
  ok: 'Заявка передана оператору.',
  bad: 'Некорректные данные формы.',
  origin: 'Недопустимый источник заявки.',
  notFound: 'Не найдено.',
  method: 'Используйте форму на сайте.',
  large: 'Слишком большой запрос.',
  media: 'Формат запроса не поддерживается.',
  notConfigured: 'Отправка заявок пока не настроена. Пожалуйста, позвоните в мастерскую.',
  delivery: 'Не удалось отправить заявку. Позвоните в мастерскую или повторите попытку позже.',
  conflict: 'Заявка уже была отправлена. Чтобы изменить данные, позвоните в мастерскую.',
  internal: 'Внутренняя ошибка. Позвоните в мастерскую.',
  rate: 'Слишком много заявок. Попробуйте позже или позвоните в мастерскую.',
};

const MAX_BODY_BYTES = 32768;

// Внутренняя ошибка запроса с фиксированным ответом (400/403/413/415).
class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'RequestError';
    this.status = status;
  }
}

// Нет DATABASE_URL: приём заявок выключен, но статика и health работают.
class RequestNotConfiguredError extends Error {
  constructor() {
    super('Приём заявок не настроен.');
    this.name = 'RequestNotConfiguredError';
  }
}

// Сравнение токена метрик за постоянное время: sha256 выравнивает длину,
// timingSafeEqual не раскрывает временем сравнения совпадение префикса.
function tokensEqual(a, b) {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function sendPlain(res, status) {
  const text =
    status === 404 ? '404 Not found' : status === 405 ? '405 Method not allowed' : '400 Bad request';
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

// Rate limit по IP: скользящее окно, по умолчанию 20 заявок / 10 минут.
export function createRateLimiter({ max, windowMs, now = Date.now }) {
  const hits = new Map();
  let lastSweep = 0;
  return {
    check(key) {
      const t = now();
      // Периодическая уборка, чтобы карта не росла от одноразовых IP.
      if (t - lastSweep >= windowMs) {
        lastSweep = t;
        for (const [k, times] of hits) {
          const fresh = times.filter((x) => t - x < windowMs);
          if (fresh.length === 0) hits.delete(k);
          else hits.set(k, fresh);
        }
      }
      const times = (hits.get(key) ?? []).filter((x) => t - x < windowMs);
      if (times.length >= max) {
        hits.set(key, times);
        return { allow: false, retryAfter: Math.max(1, Math.ceil((times[0] + windowMs - t) / 1000)) };
      }
      times.push(t);
      hits.set(key, times);
      return { allow: true, retryAfter: 0 };
    },
  };
}

function clientIp(req, trustProxy) {
  if (trustProxy) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim() !== '') {
      return forwarded.split(',')[0].trim();
    }
  }
  return req.socket?.remoteAddress || 'unknown';
}

// Ключ идемпотентности приходит заголовком из формы. Без JS (обычный
// urlencoded POST) заголовка нет: тогда ключ генерирует сервер, чтобы приём
// заявки не зависел от клиентского скрипта. Повторная отправка без JS может
// создать вторую заявку — это остаётся прежним поведением формы.
function idempotencyKey(req) {
  const value = req.headers['idempotency-key'];
  if (typeof value !== 'string') return randomUUID();
  const key = value.trim();
  return key === '' ? randomUUID() : key;
}

const DENY_PREFIXES = ['/apps', '/content', '/docs', '/tools', '/server', '/node_modules', '/deploy', '/.git'];
const DENY_EXACT = new Set([
  '/.env',
  '/.gitignore',
  '/.htaccess',
  '/package.json',
  '/package-lock.json',
  '/opencode.json',
  '/opencode.jsonc',
  '/README.md',
]);
// PHP в проекте больше нет; исходники скриптов не должны отдаваться даже как статика.
const DENY_EXT = /\.(php|log|bak|orig|save|swp|sql|ini|conf|sh|service|env|pem|key|crt|yml|yaml)$/i;

function isDenied(path) {
  if (DENY_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) return true;
  if (DENY_EXACT.has(path) || /^\/\.env\./.test(path)) return true;
  if (DENY_EXT.test(path)) return true;
  // Dot-сегменты запрещены, кроме /.well-known/.
  if (!path.startsWith('/.well-known/') && path.split('/').some((segment) => segment.startsWith('.'))) {
    return true;
  }
  return false;
}

function setStaticHeaders(res, pathname) {
  let cache;
  if (/\.(css|js)$/i.test(pathname)) cache = 'public, max-age=31536000, immutable';
  else if (/\.(avif|webp|png|jpe?g|gif|svg|ico|woff2?)$/i.test(pathname)) cache = 'public, max-age=2592000';
  else cache = 'no-cache';
  res.setHeader('Cache-Control', cache);
}

async function readBody(req) {
  const length = Number(req.headers['content-length']);
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
    throw new RequestError(413, MSG.large);
  }
  const media = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (media !== 'application/json' && media !== 'application/x-www-form-urlencoded') {
    throw new RequestError(415, MSG.media);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new RequestError(413, MSG.large);
    chunks.push(chunk);
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new RequestError(400, MSG.bad);
  }
  if (media === 'application/json') {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new RequestError(400, MSG.bad);
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw new RequestError(400, MSG.bad);
    }
    return data;
  }
  // form-urlencoded: повторные ключи — последнее значение.
  const params = new URLSearchParams(text);
  const data = {};
  for (const key of params.keys()) data[key] = params.getAll(key).at(-1);
  return data;
}

export function createHandler({ config, maxClient, createRequest, logger = console, now = Date.now, rateLimiter, readiness, metrics } = {}) {
  const state = {
    activeRequests: 0,
    draining: false,
    // Счётчики для метрик US-23/T-04: частота health/ready, время проверок, 5xx.
    healthRequests: 0,
    readyRequests: 0,
    lastReadyDurationMs: null,
    http5xx: 0,
  };

  function sendJson(res, status, body, extra = {}) {
    if (status >= 500) state.http5xx += 1;
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(payload),
      ...extra,
    });
    res.end(payload);
  }
  const limiter =
    rateLimiter ??
    createRateLimiter({ max: config.rateLimitMax, windowMs: config.rateLimitWindowMs, now });
  const siteHost = config.siteOrigin ? new URL(config.siteOrigin).host : '';

  const serve = sirv(config.publicDir, {
    dev: config.nodeEnv !== 'production',
    etag: true,
    // Dot-файлы закрыты deny-list'ом выше; /.well-known/ разрешён контрактом.
    dotfiles: true,
    setHeaders: setStaticHeaders,
    onNoMatch: (req, res) => {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('404 Not found');
    },
  });

  if (typeof createRequest !== 'function') {
    logger.warn('APP_DATABASE_URL (DATABASE_URL) не задан: POST /api/feedback отвечает 503.');
  }

  function checkOrigin(req) {
    const origin = req.headers.origin;
    if (origin === undefined || origin === '') return; // нет Origin — разрешить
    let url;
    try {
      url = new URL(origin);
    } catch {
      throw new RequestError(403, MSG.origin);
    }
    if (origin === 'null' || url.origin === 'null') throw new RequestError(403, MSG.origin);
    if (config.nodeEnv === 'production') {
      if (url.origin !== config.siteOrigin) throw new RequestError(403, MSG.origin);
    } else if (url.host !== req.headers.host && url.origin !== config.siteOrigin && url.host !== siteHost) {
      throw new RequestError(403, MSG.origin);
    }
  }

  async function handleFeedback(req, res) {
    // В activeRequests считается только /api/feedback: health-poll и статика
    // не должны мешать drain.
    state.activeRequests += 1;
    try {
      if (state.draining) return sendJson(res, 503, { success: false, message: MSG.delivery });
      checkOrigin(req);
      const limit = limiter.check(clientIp(req, config.trustProxy));
      if (!limit.allow) {
        return sendJson(res, 429, { success: false, message: MSG.rate }, { 'Retry-After': String(limit.retryAfter) });
      }
      const data = await readBody(req);
      const at = new Date(now());
      const input = validatePayload(data, { now: at });
      if (input.honeypot) return sendJson(res, 200, { success: true, message: MSG.ok });
      if (typeof createRequest !== 'function') throw new RequestNotConfiguredError();
      // Заявка, история, аудит и событие outbox пишутся одной транзакцией.
      // В MAX отсюда ничего не отправляется: это делает worker.
      await createRequest(input, { idempotencyKey: idempotencyKey(req), now: at });
      return sendJson(res, 200, { success: true, message: MSG.ok });
    } catch (err) {
      if (err instanceof RequestError) {
        return sendJson(res, err.status, { success: false, message: err.message });
      }
      if (err instanceof ValidationError) {
        return sendJson(res, 422, { success: false, message: err.message, field: err.field });
      }
      if (err instanceof RequestContractError) {
        // Ошибка разрешения ссылок в createRequest (например, неактивная
        // услуга после сида): старый контракт 422 + field.
        logger.warn(`feedback contract=${err.code}`);
        const body = { success: false, message: err.message };
        if (err.field) body.field = err.field;
        return sendJson(res, 422, body);
      }
      if (err instanceof RequestNotConfiguredError) {
        return sendJson(res, 503, { success: false, message: MSG.notConfigured });
      }
      if (err instanceof RequestServiceError) {
        logger.warn(`feedback request=${err.code}`);
        if (err.status === 409) {
          return sendJson(res, 409, { success: false, message: MSG.conflict });
        }
        // Нет активной версии согласия — конфигурация, а не данные клиента:
        // заявку можно безопасно повторить после исправления.
        if (err.status === 503) {
          return sendJson(res, 503, { success: false, message: MSG.delivery });
        }
        const body = { success: false, message: MSG.bad };
        if (err.field) body.field = err.field;
        return sendJson(res, err.status, body);
      }
      if (err instanceof DatabaseError) {
        // Заявка не сохранена; повтор безопасен. SQL и значения не раскрываются.
        logger.error(`feedback db=${err.code}`);
        return sendJson(res, 503, { success: false, message: MSG.delivery });
      }
      throw err;
    } finally {
      state.activeRequests -= 1;
    }
  }

  async function handler(req, res) {
    try {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

      // Канонический путь: decode один раз; остаточный % недопустим, поэтому
      // повторный decode в sirv ничего не меняет. req.url не переписывается.
      if (req.url.startsWith('//')) return sendPlain(res, 404);
      let url;
      let path;
      try {
        url = new URL(req.url, 'http://localhost');
        path = decodeURIComponent(url.pathname);
      } catch {
        return sendPlain(res, 400);
      }
      path = path.replace(/\/{2,}/g, '/');
      if (/[%\\\0]|\.\./.test(path)) return sendPlain(res, 404);

      if (path === '/api/feedback') {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { success: false, message: MSG.method }, { Allow: 'POST' });
        }
        return await handleFeedback(req, res);
      }

      if (path === '/api/health') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return sendJson(res, 405, { success: false, message: MSG.method }, { Allow: 'GET, HEAD' });
        }
        state.healthRequests += 1;
        return sendJson(res, 200, {
          status: 'ok',
          maxConfigured: config.maxConfigured,
          queueDepth: typeof maxClient?.queueDepth === 'function' ? maxClient.queueDepth() : 0,
          activeRequests: state.activeRequests,
          draining: state.draining,
        });
      }

      // Readiness (US-23/T-03): БД, миграции, heartbeat worker, outbox.
      // ok/degraded → 200, failing → 503. Только технические коды и счётчики.
      if (path === '/api/ready') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return sendJson(res, 405, { success: false, message: MSG.method }, { Allow: 'GET, HEAD' });
        }
        state.readyRequests += 1;
        const started = Date.now();
        let result;
        try {
          result = typeof readiness === 'function'
            ? await readiness()
            : { status: 'failing', checks: { db: { status: 'failing', code: 'db_not_configured' } } };
        } catch (err) {
          logger.error(`ready error: ${err?.name || 'unknown'}`);
          result = { status: 'failing', checks: { db: { status: 'failing', code: 'ready_failed' } } };
        }
        const durationMs = Date.now() - started;
        state.lastReadyDurationMs = durationMs;
        return sendJson(res, result.status === 'failing' ? 503 : 200, { ...result, durationMs });
      }

      // Метрики (US-23/T-04): доступ только по токену; nginx снаружи отдаёт
      // 404. Без METRICS_TOKEN маршрут неотличим от неизвестного /api/*.
      if (path === '/api/metrics') {
        if (!config.metricsToken) {
          return sendJson(res, 404, { success: false, message: MSG.notFound });
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return sendJson(
            res,
            405,
            { error: { code: 'method_not_allowed', message: 'Метод не поддерживается.' } },
            { Allow: 'GET, HEAD' },
          );
        }
        const authorization = req.headers.authorization;
        let token = '';
        // Схема регистронезависима (RFC 7235): «bearer» тоже допустим.
        if (typeof authorization === 'string' && authorization.slice(0, 7).toLowerCase() === 'bearer ') {
          token = authorization.slice(7).trim();
        } else if (typeof req.headers['x-metrics-token'] === 'string') {
          token = req.headers['x-metrics-token'].trim();
        }
        if (!token || !tokensEqual(token, config.metricsToken)) {
          return sendJson(res, 401, { error: { code: 'unauthorized', message: 'Неверный токен метрик.' } });
        }
        if (typeof metrics !== 'function') {
          return sendJson(res, 503, { error: { code: 'service_unavailable', message: 'Метрики временно недоступны.' } });
        }
        let snapshot;
        try {
          snapshot = await metrics();
        } catch (err) {
          logger.error(`metrics error: ${err?.name || 'unknown'}`);
          return sendJson(res, 503, { error: { code: 'service_unavailable', message: 'Метрики временно недоступны.' } });
        }
        const wantPrometheus =
          url.searchParams.get('format') === 'prometheus' ||
          String(req.headers.accept || '').includes('text/plain');
        if (wantPrometheus) {
          const text = renderPrometheus(snapshot);
          res.writeHead(200, {
            'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Length': Buffer.byteLength(text),
          });
          return res.end(text);
        }
        return sendJson(res, 200, snapshot);
      }

      if (path === '/api' || path.startsWith('/api/')) {
        return sendJson(res, 404, { success: false, message: MSG.notFound });
      }

      // Не-API: сначала метод (405, файл не отдавать), затем deny-list (404),
      // затем статика.
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendPlain(res, 405);
      if (isDenied(path)) return sendPlain(res, 404);
      await new Promise((resolve, reject) => {
        res.once('finish', resolve);
        res.once('close', resolve);
        try {
          serve(req, res);
        } catch (err) {
          reject(err);
        }
      });
      if (!res.writableEnded && !res.destroyed) sendPlain(res, 404);
    } catch (err) {
      logger.error(`handler error: ${err?.name || 'unknown'}`);
      if (!res.headersSent) {
        sendJson(res, 500, { success: false, message: MSG.internal });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }

  Object.defineProperties(handler, {
    activeRequests: { get: () => state.activeRequests },
    draining: { get: () => state.draining },
    // Для метрик US-23/T-04: частота health/ready, длительность проверок, 5xx.
    stats: {
      get: () => ({
        healthRequests: state.healthRequests,
        readyRequests: state.readyRequests,
        lastReadyDurationMs: state.lastReadyDurationMs,
        http5xx: state.http5xx,
      }),
    },
  });
  // Drain: старый процесс перестаёт принимать заявки, статика живёт.
  handler.drain = (value = true) => {
    state.draining = Boolean(value);
  };

  return handler;
}