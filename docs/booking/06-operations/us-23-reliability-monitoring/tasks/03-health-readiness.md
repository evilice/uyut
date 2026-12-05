# US-23 / T-03. Health, readiness и heartbeat worker

Статус: `done`
Зависит от: US-05/T-03
Блокирует: T-04, T-05.

## Цель

Понять, что именно сломалось: API, БД или worker. Webhook-часть появится в R2.

## Объём

- `GET /api/health` — liveness (процесс жив), без секретов.
- `GET /api/ready` — БД доступна, миграции применены, worker heartbeat свежий,
  outbox не переполнен.
- Worker heartbeat в БД/файле; отдельный health для worker.
- Проверка webhook-подписки (`active`, `checked_at`) добавляется после
  US-06/T-04; в R1 health покрывает API, БД и worker.
- Статусы `ok/degraded/failing`; понятные коды, без стеков/SQL.
- Health не раскрывает токены/chat id/ПДн.
- Метрики: время ответа health, частота.
- Документировать, что отсутствие событий само по себе не сбой.

## Результат

- При падении БД/worker health показывает проблему.
- Webhook-подписка проверяется после US-06/T-04, в R2.
- API не падает из-за health.

## Проверки

- integration: БД недоступна, worker остановлен.
- webhook: проверка подписки добавляется в US-06/T-04.
- security: нет секретов в ответе.
- manual: `curl` health/ready.

## Контракты

- `/api/health` остаётся совместимым с текущим; `/api/ready` — новый.

## Реализация

Дата: 2026-12-05.

- Миграция `0008_worker_heartbeats.sql`: таблица `worker_heartbeats`
  (`worker_id` PK, `last_seen_at`), аддитивная, прав у PUBLIC нет.
- `packages/core/src/services/heartbeat.js`: `recordWorkerHeartbeat` —
  upsert с `GREATEST` (рассинхрон часов не отбрасывает свежесть назад,
  TD-018); `getWorkerHeartbeat`. Worker пишет heartbeat в БД в существующем
  `onHeartbeat` (каждые `OUTBOX_HEARTBEAT_MS`, 30 с); сбой записи не
  останавливает доставку — только код в лог. `OUTBOX_HEARTBEAT_MS=0`
  отключает запись; проверка свежести в readiness отключается
  `READY_HEARTBEAT_MAX_AGE_MS=0` (`worker_monitoring_disabled`), CLI health
  при нулевом интервале пропускает проверку сам.
- `packages/core/src/services/readiness.js`: `getReadiness` — проверки БД
  (`SELECT 1`), миграций (`schema_migrations` и сравнение с версией образа),
  worker (свежесть heartbeat) и outbox (`getOutboxQueueStats`). Статусы
  `ok/degraded/failing`, технические коды без SQL/стеков/секретов/ПДн.
  Пустая очередь — `ok`: отсутствие событий не сбой. При недоступной БД
  дальше проверок не идёт.
- `GET /api/ready` в `apps/api/app.js`: `ok/degraded` → 200, `failing` → 503,
  другой метод → 405; в ответе `durationMs`. Без `DATABASE_URL` —
  `db_not_configured`. `/api/health` не изменён (liveness). Результат
  кэшируется на 5 с (`createCachedReadiness`): публичный флуд GET не бьёт
  в БД чаще. Счётчики частоты health/ready и длительность проверок —
  `handler.stats` для экспорта в US-23/T-04.
- Пороги в env: `READY_HEARTBEAT_MAX_AGE_MS` (90 с), `READY_OUTBOX_MAX_PENDING`
  (1000), `READY_OUTBOX_MAX_LAG_SEC` (900 с); валидация в `loadConfig`.
- Отдельный health worker'а: `node apps/worker/cli.js health` — только БД и
  свежесть heartbeat (`workerOnly`): переполнение очереди и миграции не
  отказ worker'а. failing → код 1, degraded → код 0. Healthcheck `worker` в
  `docker-compose.yml` использует эту команду каждые 30 с.
- TD-023 закрыт: `validateDatabaseUrl` в `packages/core/src/db/pool.js`
  (URL, протокол `postgres:`/`postgresql:`, непустой хост или `?host=` для
  unix-socket), вызывается в `loadConfig` API и worker и в `createPool`;
  опечатка в `DATABASE_URL` падает на старте, значение в сообщении не
  раскрывается. Key-value DSN (`host=… dbname=…`) не поддерживается —
  документированный формат только URL.
- Контракт и коды документированы: `docs/backend.md` (раздел Readiness),
  `docs/deploy.md` (мониторинг, healthcheck worker), `.env.example`.
- Проверки: unit — маршрут ready (200/503, 405, HEAD, сбой проверки,
  `db_not_configured`, счётчики), конфигурация (`DATABASE_URL`, пороги,
  `READY_HEARTBEAT_MAX_AGE_MS=0`), кэш readiness (TTL); integration
  (`npm run test:db`) — heartbeat upsert/монотонность, readiness на живой БД
  (ok, migrations_missing/pending, worker без heartbeat/протухший/отключён,
  overflow/lag, workerOnly, недоступная БД), HTTP `/api/ready` (БД
  недоступна, worker остановлен, health жив), CLI `health` (коды 0/1,
  переполнение очереди не валит health, `OUTBOX_HEARTBEAT_MS=0`). Секретов
  и строки подключения в ответах нет (проверено тестами).

## Остаток

- Проверка webhook-подписки (`active`, `checked_at`) — после US-06/T-04, R2.
- Экспорт метрик health/ready (время ответа, частота) — US-23/T-04;
  счётчики уже доступны через `handler.stats`.
- Ограничение публичного `/api/ready` (nginx allow-list/limit_req) —
  TD-033, вместе с US-23/T-04/T-05.
- Ручной `curl` health/ready на VDS — при выкате R1.
