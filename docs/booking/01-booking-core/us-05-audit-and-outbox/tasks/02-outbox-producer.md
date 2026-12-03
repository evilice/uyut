# US-05 / T-02. Outbox: схема, контракты событий и producer

Статус: `done`  
Зависит от: T-01, US-02/T-04  
Блокирует: T-03…T-06, US-04/T-02, US-06/T-03, US-07/T-03, US-09/T-05.

## Цель

Не терять события для MAX при рестарте и падении процесса, публикуя их в той
же транзакции, что и изменение.

## Объём

- `outbox_events`: `id`, `type`, `version`, `payload`, `status`
  (`pending`/`sent`/`failed`/`dead`), `attempts`, `claim_seq`,
  `next_attempt_at`, `last_error`, `dedupe_key`, `occurred_at`, `created_at`,
  `sent_at`.
- Уникальный индекс по `dedupe_key` для идемпотентности producer'а.
- Каталог типов событий и версий payload:
  `request.created`, `request.status_changed`, `alert.raised`.
  Типы `booking.*`, `digest.*`, `reminder.*` добавляются вместе с их
  producer'ами в US-04 и US-09; контракт outbox от этого не меняется.
- `enqueueOutbox(tx, event)` в той же транзакции; минимальный payload — IDs,
  статус, безопасные поля. ПДн не дублируются, если их можно прочитать по ID.
- Контракт события: `{ type, version, dedupeKey, payload, occurredAt }`.
- Producer не отправляет сообщения сам и не знает про MAX.
- Метрики: созданные события по типам, ошибки записи.

## Результат

- Смена статуса заявки создаёт аудит и outbox в одной транзакции.
- Повторная бизнес-операция не создаёт второе событие с тем же `dedupe_key`.
- Payload не содержит токенов, телефонов и текста заявки.

## Проверки

- integration: транзакция изменения заявки + аудит + outbox, rollback всего.
- integration: уникальность `dedupe_key`.
- unit: сериализация/валидация payload по каталогу.
- security: в payload нет запрещённых полей.
