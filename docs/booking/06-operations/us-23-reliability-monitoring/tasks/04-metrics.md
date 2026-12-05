# US-23 / T-04. Метрики outbox, очередей, MAX и диска

Статус: `done`
Зависит от: T-03, US-05/T-06
Блокирует: T-05, T-06, US-25/T-02.

## Цель

Дать числа для алертов и разбора: где задерживается обработка.

## Объём

- Метрики R1: outbox lag/attempts/dead, queue depth, возраст старейшего
  события, ошибки MAX по кодам, диск, память, время бэкапа, 5xx.
  Webhook age/401 добавляется с US-06/T-04.
- Формат — простой JSON/Prometheus-совместимый endpoint; доступ только из
  внутренней сети/по токену.
- Метки без ПДн (без chat id/телефона/request id в открытом виде).
- Агрегация в памяти/БД; без APM и трассировки каждого запроса.
- Метрики живут при рестарте (из БД/агрегатов), где это важно.
- Дашборд не входит; только данные для алертов US-23/T-05.
- Тесты: значения после сбоя/восстановления.

## Результат

- Видно, что именно деградирует.
- Нет секретов/ПДн в метриках.
- Алерты могут опираться на стабильные имена.

## Проверки

- integration: outbox lag, worker stop, MAX errors.
- security: endpoint закрыт.
- performance: сбор не влияет на запросы.

## Реализация

Дата: 2026-12-05.

- `packages/core/src/services/metrics.js`: `collectMetrics(pool, …)` —
  снимок без ПДн. Очередь (`getOutboxQueueStats`), ошибки доставки по кодам
  (`last_error` событий `failed/dead`, код вне allowlist → `unknown`),
  heartbeat worker и счётчик событий аудита (`getAuditStats`) — из БД,
  переживают рестарт. Кумулятивные счётчики ошибок записи outbox/аудита и
  worker'а — из памяти процесса. Память/uptime процесса, диск (`fs.statfs`
  по `METRICS_DISK_PATH`), статус бэкапа (`last-status.json` +
  `last-success.epoch` из `METRICS_BACKUP_DIR`). Недоступная БД не роняет
  сбор: `dbOk: false`, метрики процесса/диска живут. `renderPrometheus` —
  текст exposition со стабильными именами `uyut_*` для алертов T-05.
- TD-015 закрыт: `getAuditWriteErrors()` в `packages/core/src/db/audit.js`
  (счётчик по техническому коду, без SQL/ПДн) + экспорт
  `uyut_audit_events`/`uyut_audit_write_errors_total`. Алерт на остановку
  записи аудита — T-05.
- `GET /api/metrics` в `apps/api/app.js`: без `METRICS_TOKEN` — `404`
  (маршрут неотличим от неизвестного `/api/*`); токен —
  `Authorization: Bearer` или `X-Metrics-Token`, сравнение за постоянное
  время; `401`/`405`/`503` — единый конверт `{ error: { code, message } }`.
  JSON по умолчанию, Prometheus — `?format=prometheus` или
  `Accept: text/plain`. Снимок кэшируется `createCachedReadiness`
  (`METRICS_TTL_MS`, 5 с) — частый scrape не бьёт в БД чаще TTL. Счётчик
  `http5xx` добавлен в `handler.stats` (считается в `sendJson`).
- Конфигурация: `METRICS_TOKEN` (≥ 16 символов без пробелов, валидация на
  старте, значение не раскрывается), `METRICS_TTL_MS`, `METRICS_DISK_PATH`
  (по умолчанию `PUBLIC_DIR`), `METRICS_BACKUP_DIR` (fallback `BACKUP_DIR`).
- `deploy/nginx.conf`: `location = /api/metrics` снаружи отдаёт JSON-404,
  идентичный ответу Node для неизвестного `/api/*` (заблокированный маршрут
  не отличим от несуществующего); endpoint не публикуется даже с токеном.
  Scrape из внутренней сети (`docker compose exec app wget …`, пример в
  `docs/backend.md`).
- Каталог бэкапов в контейнер app не монтируется: `700 root` против
  процесса `node`; в prod секция `uyut_backup_*` endpoint'а отсутствует,
  те же числа на хосте даёт `backup.prom` (T-01) — их читает T-05.
- Контракт документирован: `docs/backend.md` (раздел «Метрики», таблица
  маршрутов и конфигурации), `.env.example`.
- Проверки: unit — сбор с заглушками БД/ФС, нормализация кодов (allowlist и
  формат `DB_UNAVAILABLE`/`PG_*`, в JSON и Prometheus одинаково), рендер
  (HELP/TYPE ровно один раз на имя при нескольких кодах, пропуск пустых
  секций), бэкап из файлов, валидация; счётчик ошибок записи аудита на
  реальном сбое `client.query` (TD-015); закрытость маршрута, auth (Bearer
  регистронезависим, X-Metrics-Token), HEAD, форматы, 405/503 (включая
  неподключённый сбор), счётчик 5xx, конфиг. Integration (`npm run test:db`)
  — живая БД: статусы очереди и ошибки по кодам, сбой/восстановление
  worker'а (lag растёт → доставка обнуляет), испорченный `last_error` →
  `unknown` без текста клиента, недоступная БД (`dbOk false`, строки
  подключения нет), ПДн заявки не попадают в JSON и рендер; HTTP + БД:
  токен, числа очереди, `200 dbOk false` при недоступной БД.
  `npm test` 248/248 (три прогона), `test:db` 275/275.
- Независимое ревью (2026-12-05): исправлены флейк-ассерт на подстроку цифр
  в RSS, дубли HELP/TYPE в Prometheus-рендере, добавлен тест реального
  инкремента `getAuditWriteErrors`, JSON-404 nginx неотличим от Node,
  коды процессных счётчиков нормализуются при сборе, схема Bearer
  регистронезависима. Кэш endpoint'а использует покрытый тестами
  `createCachedReadiness`; проводка в `index.js` — при ручном smoke на VDS.

## Остаток

- Алерты по метрикам (пороги, дедупликация, cooldown) — US-23/T-05.
- Webhook age/401 метрики — с US-06/T-04, R2.
- Ручной smoke на VDS (scrape из внутренней сети с токеном) — при следующем
  выкате; `METRICS_TOKEN` задать в `.env` прода.
- Ограничение публичного `/api/ready` (allow-list/limit_req) — TD-033,
  решение вместе с T-05.
