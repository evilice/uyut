# US-02 / T-04. Переходы статусов заявки

Статус: `done`  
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

## Заметки

- Матрица и классификация перехода (`allowed` / `noop` / `invalid`) — чистый
  домен в `packages/core/src/domain/request-status.js`; SQL и транзакция — в
  `packages/core/src/services/requests.js` (`transitionRequest`).
- `transitionRequest(id, to, { pool, actor, source, reason, inputHash,
  expectedVersion, now })` возвращает `{ request, changed, event }`.
  `changed: false` и `event: null` — повтор в тот же статус: история, аудит и
  версия не меняются. Устаревшая версия в повторе даёт `409 version_conflict`.
- Порядок проверок в транзакции: `SELECT ... FOR UPDATE` → `404` → матрица
  (`409 invalid_transition`) → `expectedVersion` (`409 version_conflict`) →
  no-op или `UPDATE`/история/аудит. Поэтому конкурентные переходы с одной
  версией дают один успех и один `409`.
- `UPDATE` поднимает `version` на 1, а `first_response_at` заполняет только
  если он пуст и источник административный (`admin`, `admin_ui`,
  `max_callback`, `max_text`) или это подтверждённая AI-команда (`ai`);
  системные/клиентские переходы его не запускают. `updated_at` двигает
  существующий триггер.
- `request_status_history` получает актора, источник, причину и `created_at`;
  аудит пишется через `appendAudit` с `action = request.status_change`, в
  `before`/`after` только статус и версия. Для `source=ai`/`max_text`
  `transitionRequest` принимает `inputHash` сырого ввода и передаёт его в
  аудит; сам текст не пишется.
- TD-009: причина очищается до вставки. Телефон, e-mail, полное имя клиента и
  его части заменяются на `[телефон]`, `[email]`, `[имя]`;
  системные/автоматические источники могут передавать коды (`slot_conflict`) —
  они не содержат ПДн.
- Ошибки домена используют существующий `RequestServiceError`: `404
  not_found`, `409 invalid_transition`, `409 version_conflict`; SQL и ПДн
  наружу не попадают.
- Проверки: `npm test` — полная матрица 8×8, финальные статусы, no-op и
  маскирование; `npm run test:db` — успешный переход с историей/версией/
  `first_response_at`, неверная версия, запрещённый переход, финальный
  статус, повтор, конкурентные переходы, `404` и маскирование причины.
  Integration запускались на `TEST_DATABASE_URL=postgres://uyut:uyut@127.0.0.1:55432/uyut_test_t04`;
  helper тестовой БД принимает имена `test`/`test_tNN`.
- Для запуска integration понадобился `npm ci` в worktree (зависимость `pg`
  не была установлена).
