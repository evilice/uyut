# US-04 / T-01. Схема броней и ограничение пересечений

Статус: `done`  
Зависит от: US-01/T-02, US-02/T-01, US-03/T-01  
Блокирует: T-02…T-06, US-05/T-02, US-12/T-01.

## Цель

Гарантировать на уровне PostgreSQL, что две подтверждённые брони не занимают
пересекающийся интервал одного ресурса.

## Объём

- `bookings`: UUID, `request_id`, `resource_id`, `service_id`, `starts_at`,
  `ends_at`, `occupied_starts_at`, `occupied_ends_at`, `people`, `address`,
  `status`, `created_by`, `version`, `created_at`, `updated_at`.
- Копии правил на момент подтверждения: `duration_min`, `buffer_before_min`,
  `buffer_after_min`, `price_snapshot` (если нужен для чека).
- `occupied_starts_at = starts_at - buffer_before_min`,
  `occupied_ends_at = ends_at + buffer_after_min`; check на положительный
  интервал.
- `btree_gist` + `EXCLUDE USING gist (resource_id WITH =, tstzrange(
  occupied_starts_at, occupied_ends_at, '[)') WITH &&) WHERE (status =
  'confirmed')`.
- Статусы: `pending`, `confirmed`, `declined`, `cancelled`, `completed`,
  `no_show`.
- Частичный уникальный индекс: одна активная бронь (`pending`/`confirmed`) на
  заявку.
- FK на заявку/ресурс/услугу с `ON DELETE RESTRICT`; архивация вместо удаления.
- Индексы по ресурсу, интервалу и статусу.

## Результат

- Вставка второй подтверждённой брони на пересечение падает на ограничении,
  даже если проверка в коде пропущена.
- `pending` не участвует в ограничении и не блокирует слот.
- Изменение правил услуги не меняет `occupied_*` существующей брони.

## Проверки

- integration: две пересекающиеся confirmed → ошибка ограничения.
- integration: стык `[start, end)` разрешён, пересечение на минуту — нет.
- integration: две pending на один слот разрешены; pending + confirmed тоже.
- integration: обновление услуги не меняет occupied-поля.

## Безопасность

- В брони нет имени/телефона/e-mail; ПДн остаются в заявке.

## Заметки

- Retention-обработчик `bookings` реализован вместе с таблицей (требование
  README US-04): обезличивание стирает `address` у финальных броней старше
  срока, `pending`/`confirmed` пропускаются; аудит — `booking.anonymize`.
- Интервальный индекс для выборки занятости создаёт само EXCLUDE-ограничение
  (GiST, предикат `status = 'confirmed'`); US-03/T-02 обязан использовать то
  же выражение `tstzrange` и предикат.
