# US-02 / T-01. Схема заявок, истории статусов и идемпотентности

Статус: `ready`  
Зависит от: US-01/T-01, US-01/T-02  
Блокирует: US-02/T-02…T-05, US-04/T-03, US-11/T-01.

## Цель

Хранить заявку как управляемый лид: с номером, статусом, историей, версией и
защитой от повторной отправки.

## Объём

- `requests`: UUID `id`, последовательность `number`, `source`
  (`site`/`admin`), `form_type` (`booking`/`event`/`certificate`), `status`,
  `client_name`, `contact_type`, `contact_value`, `comment`, `payload` JSONB,
  `consent_version`, `service_id`, `resource_id`, `desired_start_at`, `people`,
  `address`, `price_snapshot`, `first_response_at`, `dedupe_hint`,
  `assigned_to`, `assigned_at`, `version`, `created_at`, `updated_at`.
- `request_status_history`: заявка, старое/новое состояние, актор, источник,
  причина, время; append-only.
- `idempotency_keys`: ключ, область, ссылка на заявку, хеш запроса, срок
  жизни; уникальный индекс `(scope, key)`.
- Статусы: `new`, `conflict`, `pending`, `confirmed`, `declined`, `cancelled`,
  `completed`, `no_show`; check-ограничение.
- Индексы: статус + дата создания, номер, нормализованный контакт, желаемый
  старт, `assigned_to`.
- Нормализованные поля контакта: телефон в `+7...`, e-mail в нижнем регистре;
  исходное значение остаётся в `payload`.

## Результат

- Заявка существует без слота и без брони.
- Номер заявки стабилен и не меняется; UUID не равен номеру.
- История статусов не редактируется и не удаляется приложением.
- Одинаковый ключ идемпотентности не может создать две строки.

## Проверки

- integration: check-ограничения статуса и источника.
- integration: уникальность `(scope, key)`, append-only истории.
- integration: удаление/анонимизация заявки не ломает историю (FK/soft delete).

## Безопасность

- PII-поля не индексируются в открытых представлениях и не попадают в логи.
- Публичных прав на таблицы нет.
