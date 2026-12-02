# US-02 / T-04. Переходы статусов заявки

Статус: `ready`  
Зависит от: T-01, T-03  
Блокирует: T-05, US-04/T-02, US-08/T-02, US-11/T-04.

## Цель

Сделать жизненный цикл заявки явным и защищённым от недопустимых переходов и
потерянных обновлений.

## Объём

- Таблица переходов:
  `new → pending/conflict/declined`,
  `pending → confirmed/declined/cancelled/conflict`,
  `conflict → pending/declined/cancelled`,
  `confirmed → completed/no_show/cancelled`;
  финальные `declined/cancelled/completed/no_show` не меняются.
- `transitionRequest(id, to, { actor, source, reason, expectedVersion })`.
- Проверка версии и статуса в одной транзакции с `SELECT ... FOR UPDATE`.
- Запись `request_status_history` с актором, причиной и источником; обновление
  `version` и `updated_at`.
- `first_response_at` выставляется при первом действии администратора, если ещё
  пуст.
- Событие для outbox/карточки формируется через общий producer (US-05) или
  возвращается как доменный факт до его появления.
- Ошибки: `409 invalid_transition`/`version_conflict`, `404 not_found`.

## Результат

- Нельзя перевести `confirmed` в `new` или изменить финальный статус.
- Два администратора не перезаписывают друг друга молча.
- История отражает «кто, когда, почему».

## Проверки

- unit: полная матрица переходов, включая запрещённые.
- integration: конкурентные переходы с одной версией — один успех, второй
  `409`.
- integration: повторный переход в тот же статус не плодит историю.
- integration: финальные статусы неизменяемы.

## Контракты

- Доменный факт: `{ requestId, from, to, actorId, source, reason }`.
