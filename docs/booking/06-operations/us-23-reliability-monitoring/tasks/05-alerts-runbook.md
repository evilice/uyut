# US-23 / T-05. Алерты в MAX и Telegram, runbook

Статус: `done`
Зависит от: T-02…T-04
Блокирует: T-06, приёмку US-23.

## Цель

Сообщать о проблеме раньше клиентов и давать действие, а не шум.

## Объём

- Алерты R1: БД недоступна, worker остановлен/outbox lag растёт, диск
  заполнен, бэкап не создан/не восстановлен, MAX 401/403. Webhook-алерты
  добавляются вместе с US-06/T-04 в R2.
- Каналы: рабочая группа MAX и Telegram разработчика; при отказе VDS алерты не
  уходят — принятый риск.
- Actionable-текст: что сломано, что проверить, ссылка на runbook; без ПДн.
- Анти-шум: дедупликация, cooldown, повтор только при сохраняющейся проблеме.
- Runbook: зафиксировать, оценить влияние, восстановить, уведомить, записать
  выводы.
- Тест алерта в тестовый чат; проверка, что секреты не утекают.
- Метрики: доставленные/подавленные алерты.

## Результат

- Владелец/разработчик узнают о сбое.
- Алерт ведёт к действию, не спамит.
- При отказе VDS есть понятный ручной план.

## Проверки

- integration: пороги, дедупликация, cooldown.
- manual: тестовый алерт MAX/Telegram.
- security: нет ПДн/секретов.

## Контракты

- `alert.raised` в outbox; канал доставки — US-05/T-04.

## Реализация

Дата: 2026-12-05.

- Контур — `deploy/alerts.sh`, cron на хосте VDS каждые 5 минут
  (`/etc/cron.d/uyut-alerts`), в конвенции `backup.sh`/`restore.sh`:
  flock (код 75), точечное чтение `.env`, атомарные записи, логи без ПДн.
  Сигналы: `/api/metrics` (scrape `docker compose exec app node` + fetch:
  токен через stdin, в argv хоста и контейнера его нет), `backup.prom`/
  `restore.prom` на хосте (TD-035 закрыт), диск — `df` по проекту и
  каталогу бэкапов.
- Коды R1: `app_unavailable`, `db_unavailable`, `worker_stopped`,
  `outbox_lag`, `outbox_dead`, `max_auth` (коды MAX 401/403: `max_config`,
  `access`, `http_401/403`), `disk_full`, `backup_failed`, `backup_old`
  (RPO 24 ч + запас, порог 25 ч), `restore_failed`, `restore_old` (8 дней),
  `audit_write_errors` (остаток T-04/TD-015). Пороги — env `ALERT_*`.
- Каналы: MAX — `alert.raised` в outbox (`dedupe_key =
  alert.raised:<код>:<epoch>`), доставляет worker US-05/T-04; при мёртвой
  БД/несвежем heartbeat/ошибке enqueue — прямой MAX Bot API с хоста.
  Telegram разработчика — всегда напрямую. Отказ VDS — алерты не уходят
  (принятый риск, ручной план в runbook). Секреты — только через
  `curl --config -` и stdin, не в argv; ответы каналов удаляются.
- Actionable-текст — единый каталог `ALERT_TEXTS` в
  `packages/max/src/message.js`: `renderAlertRaised` (код, уровень, что
  сломано, что проверить, runbook) и `renderAlertResolved`. Скрипт
  рендерит тем же кодом через node в контейнере app; app недоступен —
  сокращённый текст с кодом и runbook. Неизвестный код — общий текст,
  значения экранируются.
- Анти-шум: состояние per-code (`ALERT_STATE_DIR/*.state`), cooldown 6 ч,
  повтор только при сохраняющейся проблеме, «✅ Восстановлено» при снятии
  (новый эпизод алертит сразу); недоступный источник сигнала не снимает
  чужие firing-состояния; отказ всех каналов — повтор на следующем прогоне.
- Метрики контура — `alerts.prom`: доставленные/подавленные/ошибки по
  каналам, firing, scrape, свежесть прогона.
- Runbook — [`docs/alerts-runbook.md`](../../../../alerts-runbook.md):
  коды и действия, разбор инцидента (зафиксировать → оценить влияние →
  восстановить → уведомить → выводы), журнал
  [`docs/incidents.md`](../../../../incidents.md), установка (METRICS_TOKEN,
  Telegram-бот, cron), тестовый алерт `ALERT_SEND_TEST` в тестовый чат,
  план при отказе VDS.
- TD-033 закрыт: публичный `/api/ready` ограничен `limit_req`
  (10r/m на IP, burst 5) — контур алертов внутренний, allow-list не нужен,
  ручные проверки выката не задеты. Проверено `nginx -t` в docker.
- Проверки: `deploy/test/alerts.test.js` (`npm run test:alerts`, добавлен
  в CI) — пороги всех кодов и их границы, дедупликация/cooldown/
  восстановление (включая отказ recover-отправки и перевод часов назад),
  каналы и fallback, недоступный источник не снимает чужие firing-состояния,
  секреты не в argv/логах/метриках (scrape исполняется настоящим node-кодом
  с подменённым fetch: проверяются argv процесса и заголовок), конфигурация
  fail-closed, flock, `ALERT_SEND_TEST` (только env), SQL enqueue на реальном
  PostgreSQL (миграции + `ON CONFLICT`); `packages/max/test/message.test.js`
  — каталог текстов, экранирование, отсутствие ПДн; `delivery.test.js` —
  обновлённый текст `alert.raised`. `npm test` 252/252, `test:db` 279/279,
  `test:alerts` 29/29, `test:backup`/`test:restore` зелёные, `nginx -t` ok.
- Независимое ревью (2026-12-05, два прохода): исправлены токен метрик в
  argv wget внутри контейнера (scrape переведён на node+fetch через stdin),
  ложные «✅ Восстановлено» при недоступном источнике backup/restore
  (ветки больше не mark'ают чужие коды), `ALERT_SEND_TEST` из .env
  (теперь только env), таблица открытых TD, JSON-ошибки nginx для мёртвого
  app в `/api/ready`, длина чисел в валидации, fallback-текст восстановления
  с runbook. Принятый риск частичного отказа канала записан в TD-036.
  Повторное ревью: блокеров нет.

## Остаток

- Установка на VDS (раздел 5 runbook): `METRICS_TOKEN` в `.env` прода
  (остаток T-04), Telegram-бот разработчика (`TELEGRAM_BOT_TOKEN`/
  `TELEGRAM_CHAT_ID`), cron `uyut-alerts`, тестовый алерт в тестовый чат
  (ручной smoke MAX/Telegram) и запись результата в журнал выката.
- Webhook-алерты — с US-06/T-04, R2.
