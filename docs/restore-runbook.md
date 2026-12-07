# Runbook: восстановление PostgreSQL из бэкапа

Статус: `active`
Дата: 2026-12-05
Задача: US-23/T-02. Основание: [deploy.md](deploy.md#бэкапы-postgresql),
[карточка T-02](booking/06-operations/us-23-reliability-monitoring/tasks/02-restore.md).

Runbook позволяет владельцу (`owner`) действовать без разработчика.
RPO — 24 часа, RTO — 4 часа для логических сбоев и порчи данных. Отказ всего
VDS теряет и прод, и бэкапы — принятый риск R1; в этом случае действует
владелец, данные восстанавливаются из последнего доступного бэкапа на новом
сервере, гарантий RTO нет.

## 1. Где что лежит

| Что | Где | Права |
|---|---|---|
| Бэкапы | `/mnt/backups/uyut` (отдельный диск/раздел VDS) | каталог `700`, файлы `600`, владелец — root |
| Ключ шифрования | `/etc/uyut/backup.key` | `600`, владелец — root |
| Копия ключа | **вне VDS у `owner`** (менеджер паролей/сейф) | без неё бэкапы не расшифровать |
| Рабочая копия проекта | `/srv/uyut` | — |
| Лог бэкапа | `/var/log/uyut-backup.log` | — |
| Лог восстановления | `/var/log/uyut-restore.log` | stderr `pg_restore`/`psql` фильтруется от `DETAIL` и значений строк; `pg_restore --list` не фильтруется (TOC без значений) |

Файлы бэкапа: `uyut-<UTC>-<pid>.dump.enc` и метаданные `.dump.enc.json`
(дата, размер, sha256). Служебные: `last-status.json` (последний бэкап),
`last-success.epoch`, `backup.prom`, `last-restore.json` (последнее
восстановление), `restore-history.jsonl` (журнал всех восстановлений),
`restore.prom`.

Ключ — одна строка ≥ 32 символов. Ротации пока нет (TD-028): при замене
ключа старый обязан храниться до конца retention старых бэкапов, иначе
история не восстановится. Шифрование AES-256-CBC без MAC (TD-029):
повреждение ловит sha256, целенаправленную подмену — нет; каталог бэкапов
закрыт `700`, доступ к нему равнозначен доступу к ключу.

## 2. Плановые проверки

Бэкап — ежедневно в 03:17 по времени сервера (MSK, UTC+3; 00:17 UTC,
`/etc/cron.d/uyut-backup`), восстановление-тест — еженедельно в понедельник
04:30 MSK (01:30 UTC, `/etc/cron.d/uyut-restore`). Оба cron
устанавливаются по [deploy.md](deploy.md#бэкапы-postgresql) и разделу 6 ниже.

Раз в неделю (и после каждого инцидента) проверить:

```bash
cat /mnt/backups/uyut/last-status.json    # status: ok, возраст ≤ 24 ч
cat /mnt/backups/uyut/last-restore.json   # status: ok, rto_ok: 1
tail -n 5 /mnt/backups/uyut/restore-history.jsonl
cat /var/lib/uyut-alerts/alerts.prom      # last_run_success 1, firing 0 (alerts-runbook §6)
```

Норма: `last-status.json` — `ok`; `last-restore.json` — `ok`,
`backup_age_seconds` ≤ 86400, `duration_seconds` ≤ 14400, `rto_ok: 1`,
`restore_db_dropped: 1`. Отклонение — инцидент по разделу 5.

## 3. Проверенное восстановление (штатный путь)

`deploy/restore.sh` сам сверяет sha256, возраст (≤ 24 ч), расшифровывает,
восстанавливает во **временную** БД внутри контейнера `db`, прогоняет smoke
(миграции, заявки, история, аудит, outbox) и удаляет временную БД. Прод-БД
не затрагивается. В отчёте только счётчики — ПДн нет.

```bash
cd /srv/uyut
sudo BACKUP_DIR=/mnt/backups/uyut \
  BACKUP_ENCRYPTION_KEY_FILE=/etc/uyut/backup.key ./deploy/restore.sh
```

- Без аргумента берётся самый свежий бэкап; конкретный файл — первым
  аргументом: `./deploy/restore.sh /mnt/backups/uyut/uyut-….dump.enc`.
- Успех: `restore: ok file=… age=…s duration=…s rto_ok=1 … db=… (удалена)`,
  код `0`, отчёт `last-restore.json`.
- Восстановление бэкапа старше 24 часов (при инциденте):
  `RESTORE_MAX_AGE_HOURS=0 ./deploy/restore.sh <файл>`. Это осознанное
  решение: данные старше суток будут потеряны.
- Параллельный запуск завершается кодом `75` — дождитесь первого.

Результат записывается в `restore-history.jsonl` автоматически. При ручном
прогоне дополнительно зафиксируйте дату, файл, возраст и длительность в
журнале инцидентов владельца.

## 4. Полное восстановление прод-БД (крайняя мера)

Только если данные прод-БД повреждены/утеряны и подтверждено, что бэкап
восстанавливается (раздел 3). Потеря — до 24 часов данных. Действует `owner`,
при возможности — с разработчиком на связи.

`restore.sh` всегда удаляет временную БД после проверки и для переключения
не используется. Порядок: проверить бэкап (раздел 3), остановить запись,
переименовать рабочую БД и восстановить дамп прямо в новую `uyut`.

1. Остановить запись: `docker compose stop app worker` (nginx можно оставить —
   форма будет отдавать `503`, заявки не теряются молча).
2. Сохранить текущее состояние, если БД жива:
   `sudo BACKUP_DIR=/mnt/backups/uyut BACKUP_ENCRYPTION_KEY_FILE=/etc/uyut/backup.key ./deploy/backup.sh`
   (внеплановый бэкап «до восстановления»).
3. Проверить выбранный бэкап по разделу 3: `restore: ok`, smoke прошёл,
   `restore_db_dropped: 1`. Запомнить имя файла бэкапа.
4. Переименовать рабочую БД (все соединения с `uyut` закрыты — app/worker
   остановлены):

   ```bash
   docker compose exec db sh -c 'psql -U "$POSTGRES_USER" -d postgres -c "ALTER DATABASE uyut RENAME TO uyut_broken_$(date -u +%Y%m%d);"'
   ```

   Если `ALTER DATABASE` падает на активных соединениях — найти и завершить
   их: `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'uyut';`.
5. Создать чистую целевую БД и восстановить дамп прямо в неё:

   ```bash
   docker compose exec db sh -c 'createdb -U "$POSTGRES_USER" uyut'
   install -m 600 /dev/null /tmp/uyut-restore.dump
   openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
     -pass file:/etc/uyut/backup.key \
     -in /mnt/backups/uyut/uyut-….dump.enc > /tmp/uyut-restore.dump
   docker compose exec -T db sh -c 'pg_restore -U "$POSTGRES_USER" -d uyut --no-password --exit-on-error --no-owner --no-acl' < /tmp/uyut-restore.dump
   rm -f /tmp/uyut-restore.dump
   ```

   Если `pg_restore` упал — сервисы не поднимать: вернуть имя
   `ALTER DATABASE uyut_broken_… RENAME TO uyut;`, эскалация разработчику.
6. Восстановить роль приложения и права. `pg_restore` идёт с `--no-acl`,
   поэтому после восстановления нужно идемпотентно создать/настроить
   `uyut_app` и раздать гранты. `db:migrate` применит только недостающие
   миграции (если бэкап старше образа), а роль и права обновит в любом случае:

   ```bash
   # IMAGE_TAG — образ не старше бэкапа; для текущего выката можно взять
   # `git rev-parse --short HEAD` или тег из журнала выката.
   IMAGE_TAG=<sha> docker compose --profile tools run --rm --no-deps migrate
   IMAGE_TAG=<sha> docker compose run --rm --no-deps app node packages/core/src/db/cli.js whoami
   # ожидается {"user":"uyut_app","superuser":"off"}
   ```

   Без этого шага API/worker не получат доступ к восстановленным таблицам.
7. Поднять сервисы: `docker compose up -d --wait app worker`.
8. Smoke: `/api/health`, тестовая заявка через форму в **тестовый** канал,
   сообщение дошло, дублей нет.
9. БД `uyut_broken_…` не удалять до разбора инцидента; затем удалить вручную.
10. Записать инцидент: дата, причина, файл бэкапа, возраст, длительность,
    потерянные данные, выводы.

### Ручная проверка бэкапа (если скрипт недоступен)

```bash
cd /srv/uyut
# 1. Сверить sha256 с метаданными
sha256sum /mnt/backups/uyut/uyut-….dump.enc   # сравнить с .dump.enc.json
# 2. Расшифровать во временный файл с правами 600
install -m 600 /dev/null /tmp/uyut-restore.dump
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
  -pass file:/etc/uyut/backup.key \
  -in /mnt/backups/uyut/uyut-….dump.enc > /tmp/uyut-restore.dump
# 3. Временная БД и восстановление
docker compose exec db sh -c 'createdb -U "$POSTGRES_USER" uyut_restore_manual'
docker compose exec -T db sh -c 'pg_restore -U "$POSTGRES_USER" -d uyut_restore_manual --no-password --exit-on-error --no-owner --no-acl' < /tmp/uyut-restore.dump
# 4. Smoke: миграции и чтение заявок (только счётчики).
#    Для схемы 0009+ добавить -c "SELECT count(*) FROM consent_versions;"
#    (значение должно быть > 0, иначе приём заявок не сохранит версию согласия).
#    Для схемы 0010+ добавить -c "SELECT count(*) FROM retention_policy;"
#    (значение должно быть > 0, иначе retention-джоба не сможет работать)
docker compose exec db sh -c 'psql -U "$POSTGRES_USER" -d uyut_restore_manual -c "SELECT count(*) FROM schema_migrations;" -c "SELECT count(*) FROM requests;" -c "SELECT count(*) FROM outbox_events;"'
# 5. Убрать временную БД и расшифрованный файл
docker compose exec db sh -c 'dropdb -U "$POSTGRES_USER" --force uyut_restore_manual'
rm -f /tmp/uyut-restore.dump
```

Параметры шифрования обязаны совпадать с `deploy/backup.sh`
(`aes-256-cbc`, `-pbkdf2`, `-iter 200000`). Расшифрованный дамп содержит ПДн:
не копировать с VDS, не оставлять после проверки.

## 5. Ошибки и действия

Ошибка восстановления — **блокирующий инцидент**, не «попробуем позже».
Пока восстановление не доказано, бэкап не считается рабочим.

| Код в отчёте | Значение | Действие |
|---|---|---|
| `no_backup` | бэкапов нет | Проверить cron бэкапа, диск, `last-status.json`; запустить бэкап вручную |
| `missing_meta` / `bad_meta` | нет/битые метаданные | Взять предыдущий бэкап; разобраться, почему файл потерян |
| `sha_mismatch` | файл повреждён | Взять предыдущий бэкап; проверить диск (`smartctl`, `dmesg`) |
| `stale_backup` | бэкап старше 24 ч | Проверить, почему бэкап не создавался; при инциденте `RESTORE_MAX_AGE_HOURS=0` |
| `decrypt` / `verify` | неверный ключ или битый архив | Сверить ключ с копией у `owner`; попробовать предыдущий бэкап |
| `create_db` / `restore` / `smoke` | сбой PostgreSQL/дампа | `docker compose ps`, `docker compose logs db`; место на диске; предыдущий бэкап |
| `cleanup` | временная БД не удалена | Удалить вручную (команда в stderr отчёта); в ней ПДн |
| `missing_key` / `weak_key` / `key_format` / `key_owner` / `key_permissions` | проблема ключа | Восстановить ключ из копии у `owner`, права `600`, владелец root |
| `bad_age_limit` / `bad_rto` | ошибка конфигурации лимитов | `RESTORE_MAX_AGE_HOURS` — целое `0..876000`, `RESTORE_RTO_SECONDS` — целое `1..31536000` |
| `missing_tool` | на хосте нет команды | Установить пакет (openssl, docker, coreutils, flock) |
| `missing_lib` | нет `deploy/lib/restore-stderr.sh` | Обновить рабочую копию `/srv/uyut` из репозитория |
| `report` / `metrics` | отчёт/метрика не записаны | Проверить диск и права на `BACKUP_DIR`; само восстановление могло пройти — сверить с логом |
| `failed` (без кода) | непредвиденный сбой | Смотреть stderr в логе запуска; эскалация разработчику |
| `same_device` (бэкап) | бэкап на диске БД | Смонтировать отдельный диск, перенести `BACKUP_DIR` |

Полный stderr `pg_restore`/`psql` в общий лог не пишется: он может содержать
значения строк (ПДн). Для ручного разбора запустить скрипт с
`RESTORE_DEBUG=1` — тогда в терминал выводятся первые 80 строк stderr; в cron
этот флаг не задаётся. `pg_restore --list` читает только оглавление архива и
не фильтруется, чтобы не скрыть ошибки Docker/формата. Фильтр рассчитан на
английскую локаль сервера (`en_US` в `postgres:16-alpine`); при смене
`lc_messages` его нужно проверить (TD-042).

Если подряд не восстанавливаются несколько бэкапов — эскалация разработчику
немедленно: под угрозой RPO/RTO всего сервиса.

## 6. Установка cron на VDS (один раз)

Бэкап (из [deploy.md](deploy.md#бэкапы-postgresql)) и еженедельный
restore-test:

```cron
# /etc/cron.d/uyut-backup
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
17 3 * * * root cd /srv/uyut && BACKUP_DIR=/mnt/backups/uyut BACKUP_ENCRYPTION_KEY_FILE=/etc/uyut/backup.key ./deploy/backup.sh >>/var/log/uyut-backup.log 2>&1

# /etc/cron.d/uyut-restore
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
30 4 * * 1 root cd /srv/uyut && BACKUP_DIR=/mnt/backups/uyut BACKUP_ENCRYPTION_KEY_FILE=/etc/uyut/backup.key ./deploy/restore.sh >>/var/log/uyut-restore.log 2>&1
```

После установки:

1. Дождаться первого планового запуска (или запустить вручную).
2. Записать дату, результат и код выхода: `last-status.json`,
   `last-restore.json`, `restore-history.jsonl`.
3. Проверить, что `backup.prom` и `restore.prom` обновились (mtime, значения).
4. Проверить права: каталог `700`, файлы `600`, ключ `600`.
5. Убедиться, что копия ключа лежит вне VDS у `owner`.

На VDS с одним диском (принятый риск TD-034) в строку cron бэкапа
добавляется `BACKUP_ALLOW_SAME_DEVICE=1`; при подключении второго диска
флаг убирается, каталог переносится на него.

Алерты на ошибки бэкапа/восстановления и возраст бэкапа подключены
(US-23/T-05): `deploy/alerts.sh` читает `backup.prom`/`restore.prom` на хосте
и поднимает `backup_failed`/`backup_old`/`restore_failed`/`restore_old`.
Установка и разбор — [`alerts-runbook.md`](alerts-runbook.md). Плановая
проверка вручную — раздел 2.