# US-24 / T-02. Политика хранения и job-ы очистки

Статус: `done`
Зависит от: T-01, US-05/T-01  
Блокирует: T-03, T-06, приёмку US-24.

## Цель

Автоматически соблюдать сроки, а не помнить о них вручную.

## Объём

- `retention_policy`: тип данных, срок, основание, действие
  (`delete`/`anonymize`), кто утвердил.
- Сроки R1: заявки/брони — 12 месяцев после мероприятия/последнего контакта,
  аудит — 12 месяцев, логи — 30 дней, бэкапы — 30 дней. Аудио (сразу/24 часа),
  расшифровки (30 дней) и сырые webhook (7 дней) добавляются вместе с US-15
  и US-06.
- Job-ы: dry-run, пачки, идемпотентность, метрики удалённых/анонимизированных,
  отчёт.
- Очистка истёкших `idempotency_keys` по `expires_at` (TD-012; решение
  US-23/T-02 от 2026-12-05): ключи живых заявок не затрагиваются, срок
  хранения согласуется с общей политикой.
- Не удалять активную бронь/незавершённое обращение; такие записи пропускаются
  и попадают в отчёт.
- Аудит append-only: обычный `DELETE` запрещён триггером. Для обещанных
  12 месяцев нужен привилегированный механизм (партиции по месяцу или
  отдельная роль/операция с явным основанием), иначе срок из политики
  невыполним.
- Логи (30 дней) — внешняя ротация (logrotate/Docker), отдельно от job-ов БД;
  job не должен пытаться удалять строки аудита обычным DML.
- Удаление не ломает аудит: ПДн минимизируются, ID/факт остаются.
- Логи job-ов без ПДн.
- Ручной запуск и расписание; защита от параллельного запуска.

## Результат

- Сроки соблюдаются автоматически.
- Активные брони не теряются.
- Есть отчёт и dry-run перед удалением.

## Проверки

- integration: каждый тип данных, границы срока, активная бронь.
- integration: повторный job не удаляет лишнее.
- security: отчёт без ПДн.

## Реализация (2026-12-06)

- Миграция `packages/core/migrations/0010_retention.sql`: `retention_policy`
  (интервал, действие, обработчик, основание, утвердивший), `retention_state`
  (singleton для метрик), controlled-DELETE аудита через
  `uyut.audit_retention_before`, частичный индекс по финальным заявкам.
- `packages/core/src/db/retention.js` — SQL; `services/retention.js` — джоба:
  dry-run по умолчанию, `--apply`, пачки, advisory lock `727002`,
  идемпотентность, обезличивание заявок, удаление старого аудита и истёкших
  ключей, отчёт и `retention.run` в аудите.
- CLI — `node apps/worker/cli.js retention [--apply] [--batch-size N]
  [--types a,b]`; lock → код 75. Cron/логи — `docs/deploy.md`,
  runbook — `docs/retention-runbook.md`.
- Метрики `uyut_retention_*` в `/api/metrics` (snapshot `retention`).
- Внешние сроки: `deploy/journald/uyut.conf` (30 дней для stdout
  контейнеров), `deploy/logrotate/uyut` (30 дней для `uyut-*.log`),
  retention бэкапов в `backup.sh`.
- TD-012 (истёкшие ключи) закрыт.
- Проверки: `packages/core/test/retention.test.js` (dry-run, границы,
  активные/будущие заявки, повтор, аудит append-only, lock, метрики, ПДн),
  `apps/worker/test/integration/retention-cli.test.js` (CLI, apply, lock 75).

## Выкат R1 (2026-12-06)

- Выкачен `44c3ea2`: миграции `0009`–`0010` (всего 10), образ
  `uyut-app:44c3ea2`, `app`/`worker` healthy.
- Установлены `deploy/journald/uyut.conf` (`MaxRetentionSec=30day`),
  `deploy/logrotate/uyut`, cron `/etc/cron.d/uyut-retention` (`10 4 * * *`).
- Первый dry-run: `matched 1` (истёкший `idempotency_keys`); `--apply`:
  `affected 1, deleted 1`; `retention_state=ok`; метрики
  `uyut_retention_*` отдаются. Детали — журнал
  [`RELEASE-1.md` §11](../../../RELEASE-1.md#11-журнал-выката).

## Контракты

- Отчёт `runRetention` (`types[]`, `totals`) и `retention_state` используются
  US-24/T-06 и метриками; тип `retention` — в аудите.
