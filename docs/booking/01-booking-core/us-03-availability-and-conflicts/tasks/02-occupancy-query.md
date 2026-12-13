# US-03 / T-02. SQL-выборка занятости и блокировок

Статус: `done`  
Зависит от: US-01/T-02, T-01, US-04/T-01 (схема `bookings`)  
Блокирует: T-03, US-04/T-03, US-12/T-01.

## Цель

Читать занятость за день одним предсказуемым запросом, не подтягивая лишние
ПДн и не делая N+1.

## Объём

- `loadDayContext(resourceId, date)` в `packages/core/src/db/availability.js`:
  ресурс, услуги, рабочие часы, блокировки, подтверждённые брони.
- Для броней вернуть `starts_at`, `ends_at`, `occupied_starts_at`,
  `occupied_ends_at`, `service_id`, `request_id`, `people`.
- Учитывать только `bookings.status = 'confirmed'`; `pending` не занимает слот.
- Границы дня — в `Europe/Saratov`, запрос к `timestamptz` UTC; бронь,
  выходящая за полночь, не обрезается молча.
- Индекс под выборку по ресурсу и пересечению интервала.
- Никаких имён, телефонов и комментариев в выборке доступности.

## Результат

- Один запрос на день/ресурс, независимо от числа броней.
- `pending` и заявки без брони не влияют на занятость.
- Блокировки и брони возвращаются раздельно.

## Проверки

- integration: границы дня, бронь с буфером до/после, блокировка на весь день.
- integration: `pending` не попадает в занятость.
- integration: `EXPLAIN` использует индекс, нет seq scan на десятках тысяч
  броней.
- integration: запрос не возвращает PII-колонки.

## Контракты

- `busy` — только подтверждённые брони; `blocks` — отдельный список.
- `occupiedRange` из `US-01/T-03` возвращает нейтральные `startsAt`/`endsAt`;
  в `busy` они передаются как `occupiedStartsAt`/`occupiedEndsAt`, а сырые
  границы брони — как `startsAt`/`endsAt`.

## Заметки

- `calendar_blocks` в `US-01/T-02` индексируется выражением
  `gist (resource_id, tstzrange(starts_at, ends_at, '[)'))`. Запрос занятости
  должен использовать range-оператор `&&` по этому же выражению, иначе GiST
  может не примениться. Если `EXPLAIN` показывает seq scan — добавить btree
  `(resource_id, starts_at, ends_at)` отдельной миграцией.
- Для `bookings` аналогичный индекс и `EXCLUDE`-ограничение появляются в
  `US-04/T-01`; здесь только читать готовую схему.

## Закрытие (2026-12-13)

- `loadDayContext(resourceId, date, { pool })` в
  `packages/core/src/db/availability.js`: один REPEATABLE READ-снимок, как у
  `getBookingRules`; конфигурация читается теми же функциями `db/rules.js`
  (TD-049 закрыт), занятость — одним запросом `buildDayBusyQuery`/`loadDayBusy`
  по GiST-индексу EXCLUDE-ограничения (то же выражение `tstzrange` и предикат
  `status = 'confirmed'`).
- Проекции блокировок, часов и занятости — общие мапперы
  (`mapCalendarBlockAvailability`, `mapWorkingHoursWindow`, `mapBookingBusy`);
  `getBookingRules` переведён на них, чтобы снимки не расходились.
- Проверки: `packages/core/test/availability-query.test.js` (границы дня,
  полночь, буферы, pending, блокировки, ПДн, согласованность с
  `getBookingRules`, EXPLAIN на 40k броней) и unit-тесты мапперов.
- `resource: null` при отсутствии ресурса; валидация UUID/даты и 404/422 —
  на сервисе US-03/T-03.
- Остаточный техдолг ревью: TD-054 (условный) — переиспользуемые загрузчики
  читают `note` блокировки `SELECT *` в память, проекция отбрасывает его до
  снимка; в очередь не входит до срабатывания триггера.
