# US-05 / T-03. Worker outbox: повторы, dead-letter и рестарт

Статус: `done`  
Зависит от: T-02  
Блокирует: T-04, US-06/T-03, US-07/T-03, US-09/T-05, US-23/T-03.

## Цель

Доставлять события at-least-once, переживать падение worker и не зацикливать
постоянные ошибки.

## Объём

- Отдельный процесс `apps/worker` с graceful shutdown и heartbeat.
- Выборка `FOR UPDATE SKIP LOCKED`, пачка событий, `next_attempt_at`.
- Ретраи с экспоненциальной задержкой и jitter; классификация ошибок:
  временные (429/5xx/сеть) — retry, постоянные (400/401/403) — `failed`/`dead`
  без бесконечных попыток.
- Максимум попыток и переход в `dead`; причина в `last_error` без секретов.
- Идемпотентность: гарантия at-least-once. `dedupe_key` передаётся адаптеру;
  защиту от второй доставки при падении между отправкой и записью успеха
  обеспечивает идемпотентный адаптер T-04, а не worker.
- Метрики: lag, attempts, dead-letter, ошибки по кодам, возраст старейшего
  события.
- CLI/сервис ручного повтора dead-letter для `admin`/`owner` (HTTP/UI — US-13).
- После успешной отправки payload очищается, метаданные остаются.

## Результат

- После рестарта накопленные события продолжают отправляться.
- MAX недоступен — события ждут и повторяются, а не теряются.
- Постоянная ошибка не ретраится вечно.
- Два worker-экземпляра не берут одно событие одновременно; при доставке
  короче аренды повторной отправки нет. При падении процесса между `deliver`
  и `sent` событие повторяется — адаптер T-04 дедуплицирует по `dedupeKey`.

## Проверки

- integration: падение после `deliver` до записи `sent` не теряет событие и
  оставляет его повторяемым; отсутствие дубля — T-04/T-06.
- integration: 429/5xx → retry, 401/403 → dead.
- integration: два worker'а, `SKIP LOCKED`, без одновременного захвата.
- integration: graceful shutdown не теряет взятые события.

## Контракты

- Worker зависит от интерфейса `deliver(event)`, а не от MAX напрямую.

## Реализация

Дата: 2026-12-03.

- `claimOutboxBatch` (`packages/core/src/db/outbox.js`) одной транзакцией
  выбирает `pending`/`failed` с `next_attempt_at <= now()` через
  `FOR UPDATE SKIP LOCKED`. `next_attempt_at` на время работы становится
  арендой, `attempts` растёт при захвате. Миграция `0006_outbox_claim_seq.sql`
  добавляет `claim_seq` для fencing: он растёт при каждом захвате и не
  сбрасывается ручным повтором. Перед каждой доставкой аренда продлевается
  fenced-запросом (`WHERE claim_seq = $n`); устаревший worker не
  перезаписывает `sent`/`failed`/`dead`, если событие уже забрал другой
  процесс. Упавший процесс не теряет событие: после `OUTBOX_LEASE_MS` оно
  снова готово.
- `processOutboxBatch` (`packages/core/src/services/outbox-worker.js`) отдаёт
  событие `deliver(event)` и фиксирует исход: успех очищает payload и ставит
  `sent`; временная ошибка — `failed` с экспоненциальной задержкой и jitter;
  постоянная ошибка, последняя попытка или исчерпанный `attempts` — `dead`.
  `last_error` и счётчики содержат только технический код.
- `createOutboxWorker` — цикл с `stop()`/heartbeat; `apps/worker` содержит
  конфиг, CLI (`stats`, `retry`) и процесс. Адаптер MAX — T-04: до него
  `apps/worker/index.js` завершается с понятной ошибкой, очередь не трогается.
- Dead-letter: `retryDeadOutboxEvent` принимает только `admin`/`owner`,
  возвращает событие в `failed` с `attempts = 0` и пишет аудит
  `outbox.dead_retry` в той же транзакции. HTTP/UI — US-13, административная
  сессия — US-10.
- Метрики: `getOutboxQueueStats` (статусы, due, exhausted, возраст старейшего
  события, ближайшая попытка, максимум attempts) и
  `getOutboxWorkerErrors` (кумулятивные ошибки по коду). Экспорт и алерты —
  US-23/T-04.
- Гарантия доставки — at-least-once. `dedupeKey` передаётся адаптеру; если
  процесс упал между доставкой и записью `sent`, повтор должен быть
  идемпотентным на стороне адаптера MAX (T-04).
- Проверки: `npm test` — unit-классификация, задержки и коды;
  `npm run test:db` — `packages/core/test/outbox-worker.test.js`: аренда,
  `SKIP LOCKED`, retry/backoff, permanent → dead, max attempts, рестарт после
  аренды, ручной повтор с аудитом, метрики и graceful shutdown.
