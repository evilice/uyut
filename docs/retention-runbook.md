# Retention: политика хранения и очистка

Runbook для US-24/T-02. Реализация — `packages/core/src/services/retention.js`,
политика — `retention_policy`, состояние последнего apply —
`retention_state`. Сроки утверждены владельцем 2026-12-06.

## 1. Что и когда удаляется

| Тип | Срок | Действие | Исполнитель |
|---|---|---|---|
| `requests` | 12 месяцев после мероприятия/последнего контакта | обезличивание | джоба |
| `bookings` | 12 месяцев после мероприятия/последнего изменения | обезличивание | джоба |
| `audit_events` | 12 месяцев | удаление старых строк | джоба, с cutoff |
| `idempotency_keys` | до `expires_at` | удаление | джоба |
| `logs` | 30 дней | удаление | `deploy/journald/uyut.conf`, `deploy/logrotate/uyut` |
| `backups` | 30 дней | удаление | `deploy/backup.sh` |
| `consent_versions` | бессрочно | хранение | — |

Заявка не удаляется: остаются ID, номер, история статусов, аудит и
`consent_version`. Обезличиваются имя, контакт, комментарий, адрес и `payload`.
Активные заявки (`new`, `conflict`, `pending`, `confirmed`) не трогаются.

Бронь не удаляется: обезличивается только адрес выезда (`address`) — единственные
ПДн брони; имя и контакт клиента остаются в заявке. Статус, снимки правил и
версия согласия не меняются, `version` брони растёт. Активные брони
(`pending`, `confirmed`) не трогаются; бронь без адреса вне отчёта.

## 2. Ручной запуск

Сначала всегда dry-run:

```bash
docker compose exec -T worker node apps/worker/cli.js retention
docker compose exec -T worker node apps/worker/cli.js retention --types requests,audit_events
```

Проверить `types[].matched`, `skippedActive`, `totals`. Затем применить:

```bash
docker compose exec -T worker node apps/worker/cli.js retention --apply
```

Параметры: `--batch-size N` (1–1000, по умолчанию 100), `--types a,b`.
Повторный `--apply` безопасен: уже обезличенные заявки и брони не подходят
по `updated_at` (триггер ставит `now()`), а брони — ещё и по `address IS NULL`.

Отчёт — JSON в stdout: `status`, `dryRun`, `startedAt`, `finishedAt`,
`types[]` (`dataType`, `action`, `retention`, `cutoff`, `matched`, `affected`,
`skippedActive`, `skipped`, `batches`) и `totals`. ПДн в отчёте нет.

## 3. Расписание

Пример cron на VDS (ежедневно, после бэкапа 03:17):

```cron
10 4 * * * root cd /srv/uyut && docker compose exec -T worker \
  node apps/worker/cli.js retention --apply >>/var/log/uyut-retention.log 2>&1
```

Файловые логи — [`deploy/logrotate/uyut`](../deploy/logrotate/uyut):

```bash
install -o root -g root -m 644 deploy/logrotate/uyut /etc/logrotate.d/uyut
```

Логи контейнеров — systemd-journald (`driver: journald`), срок и объём
задают `deploy/journald/uyut.conf`:

```bash
install -D -m 644 deploy/journald/uyut.conf /etc/systemd/journald.conf.d/uyut.conf
systemctl restart systemd-journald
```

`MaxRetentionSec=30day` удаляет старые записи; при нехватке места journald
может удалить раньше (это допустимо). Файловые `uyut-*.log` — logrotate.

## 4. Аудит и append-only

Обычные `UPDATE`, `DELETE` и `TRUNCATE` аудита запрещены триггером. Джоба
выставляет transaction-local `uyut.audit_retention_before` с cutoff, и
триггер разрешает удалить только строки старше него. Без настройки `DELETE`
отклоняется. Роль приложения `uyut_app` не владеет таблицами и не может
отключить триггер (TD-006); `UPDATE` аудита ей запрещён, а `DELETE` ограничен
политикой. Это граница для приложения, но не для владельца БД/миграций.

## 5. Ошибки и наблюдаемость

- `status=locked` (код 75) — уже идёт другой запуск; подождать.
- `status=failed` — `retention_state.error_code` содержит технический код;
  отчёт содержит завершённые типы, текущий тип мог примениться частично
  (пачки коммитятся по одной), повтор безопасен.
- `status=failed` из-за несовпадения `action` с поддерживаемым — джоба
  упала и не удалила данные; исправить `retention_policy`.
- `retention_failed` / `retention_old` в алертах — см. `docs/alerts-runbook.md`.
- Метрики `/api/metrics`: `uyut_retention_last_run_success`,
  `uyut_retention_last_run_age_seconds`,
  `uyut_retention_last_affected_total`,
  `uyut_retention_type_affected_total{data_type,action}`.
- ПДн в логах джобы нет: только типы, счётчики и коды.

## 6. Проверки

```bash
npm test
TEST_DATABASE_URL=... npm run test:db
```

Integration-тесты: dry-run, границы срока, активные и будущие заявки,
обезличивание, повторная идемпотентность, удаление аудита с cutoff,
запрет обычного DELETE/TRUNCATE, истёкшие ключи, lock, отчёт/метрики без ПДн,
CLI `retention` (dry-run/apply/lock 75).
