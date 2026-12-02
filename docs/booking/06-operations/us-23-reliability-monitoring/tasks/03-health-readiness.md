# US-23 / T-03. Health, readiness и heartbeat worker

Статус: `ready`  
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
