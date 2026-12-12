# Деплой и эксплуатация

Сайт разворачивается как `docker compose`: nginx принимает все запросы и
проксирует их в `app` (Node), который отдаёт статику и API. Рядом работает
`worker` — outbox → MAX. Порты `app` и `worker` наружу не публикуются; в MAX
оба ходят исходящими соединениями.

## Файлы

| Файл | Назначение |
|---|---|
| `Dockerfile` | Образ `node:22-alpine`: `apps/api`, `apps/worker`, публичные файлы, `packages/core` с миграциями, `packages/max` с клиентом MAX |
| `.dockerignore` | Не пускает в образ секреты, CA, тесты, docs, tools |
| `docker-compose.yml` | Сервисы `nginx`, `app`, `worker`, `db`, `certbot`, healthcheck, монтирование CA и TLS |
| `deploy/postgres/init/01-test-db.sh` | Создаёт отдельную тестовую БД при первом старте `db` |
| `deploy/nginx.conf` | `:80` → ACME/redirect, `:443` TLS, reverse proxy, JSON-ошибки API, перезапись `X-Forwarded-For`, rate limit `/api/ready` |
| `deploy/init-letsencrypt.sh` | Первичная выдача сертификата Let's Encrypt и запуск HTTPS |
| `deploy/renew-cert.sh` | Продление сертификата и reload nginx (по cron) |
| `deploy/backup.sh` | Ежедневный `pg_dump`, шифрование, retention и метаданные (US-23/T-01) |
| `deploy/restore.sh` | Проверенное восстановление во временную БД, smoke и отчёт (US-23/T-02) |
| `deploy/alerts.sh` | Контур алертов R1: пороги, дедупликация, cooldown, MAX/Telegram (US-23/T-05) |
| `deploy/logrotate/uyut` | Ротация файловых логов `uyut-*.log`, 30 дней (US-24/T-02) |
| `deploy/journald/uyut.conf` | 30-дневный retention stdout-логов контейнеров (US-24/T-02) |
| `deploy/test/backup.test.js` | Integration-проверка бэкапа (`npm run test:backup`) |
| `deploy/test/restore.test.js` | Integration-проверка восстановления (`npm run test:restore`) |
| `deploy/test/alerts.test.js` | Integration-проверка алертов (`npm run test:alerts`) |
| `docs/restore-runbook.md` | Runbook восстановления для `owner`: проверки, ошибки, полное восстановление |
| `docs/alerts-runbook.md` | Runbook алертов и инцидентов: коды, каналы, установка, отказ VDS |
| `docs/retention-runbook.md` | Retention: сроки, dry-run/apply, cron, аудит, ошибки (US-24/T-02) |
| `docs/drills.md` | Учения R1 (US-23/T-06): процедуры rollback/отказов и журнал результатов |
| `docs/incidents.md` | Журнал инцидентов владельца |
| `.env.example` | Образец конфигурации |
| `.github/workflows/ci.yml` | CI: `npm test`, `npm run test:db`, `npm run test:backup`, `npm run test:restore` и `npm run test:alerts` на `postgres:16-alpine` |
| `certs/russian_trusted.pem` | CA Минцифры; в git не попадает |
| `deploy/letsencrypt/`, `deploy/certbot-www/` | Сертификаты и ACME-челленджи; в git не попадают |

## Требования

- VPS с SSH, Docker Engine и compose plugin.
- DNS домена: `A`-записи `uyutengels.ru` и `www.uyutengels.ru` указывают на
  VPS. `AAAA` — только на IPv6 самого VPS; если IPv6 нет, `AAAA`-записей быть
  не должно, иначе браузеры и Let's Encrypt пойдут на старый хост и получат
  ошибку. nginx слушает и IPv4, и IPv6 (`listen [::]`).
- Порты `80` и `443` открыты в firewall провайдера и на хосте — по IPv4 и,
  если используется `AAAA`, по IPv6.
- TLS-сертификат домена: production требует `https`, иначе Origin-проверка
  отклоняет отправку формы (`403`). Сертификат выдаёт Let's Encrypt
  (`deploy/init-letsencrypt.sh`), продление — по cron.
- MAX-бот зарегистрирован, токен получен; канал руководителя создан, бот
  добавлен администратором с правом публикации.
- `MAX_CHAT_ID` получен через `npm run max:chat-id`.
- В `.env` заданы `POSTGRES_PASSWORD`, `POSTGRES_APP_PASSWORD`,
  `DATABASE_URL`, `APP_DATABASE_URL` и `TEST_DATABASE_URL`
  (см. `.env.example`); пароли в репозиторий не попадают. Оба пароля должны
  быть URL-безопасными: compose собирает из них строки подключения для
  контейнеров. `POSTGRES_USER` — владелец схемы (миграции/бэкапы); API и
  worker ходят ролью `uyut_app` (TD-006).
- На хосте рядом с `docker-compose.yml`: `.env` (права 600) и
  `certs/russian_trusted.pem`.

## Первый запуск

```bash
cp .env.example .env
# заполнить MAX_BOT_TOKEN, MAX_CHAT_ID, SITE_ORIGIN=https://uyutengels.ru,
# NODE_ENV=production, POSTGRES_PASSWORD, POSTGRES_APP_PASSWORD,
# DATABASE_URL, APP_DATABASE_URL, TEST_DATABASE_URL; при желании ACME_EMAIL
# положить CA в certs/russian_trusted.pem
docker compose config -q
docker compose up -d --wait db               # PostgreSQL + создание тестовой БД
./deploy/init-letsencrypt.sh          # сборка, сертификат, HTTPS
docker compose --profile tools run --rm --no-deps migrate
docker compose --profile tools run --rm --no-deps seed   # каталог услуг, идемпотентно
docker compose up -d --wait worker    # outbox → MAX после появления схемы
curl https://uyutengels.ru/api/health
```

`init-letsencrypt.sh` создаёт временный self-signed сертификат (иначе nginx
не стартует), поднимает стек, получает настоящий сертификат и перезагружает
nginx. Повторный запуск безопасен — существующий сертификат не
перевыпускается. Для проверки на staging-лимитах: `ACME_STAGING=1
./deploy/init-letsencrypt.sh`, затем повторить без переменной.

Проверить:

- `docker compose ps` — `app` healthy, `worker` запущен, наружу только nginx `:80` и `:443`;
- `curl -I http://<host>/` → `301` на `https://uyutengels.ru/`;
- `curl -I https://uyutengels.ru/` → `200` и `apps/web/index.html`;
- `/api/health` → `200`, `maxConfigured: true`;
- `/docs`, `/tools`, `.env`, `*.php` → `404`;
- ошибки API `400/403/405/413/415/422` — JSON, не HTML;
- остановленный `app` → `POST /api/feedback` → `503` JSON.

Локально форму удобнее проверять через `npm run dev` (Node на
`127.0.0.1:8899`), а не через compose: nginx теперь всегда редиректит на
HTTPS. Если проверять через compose, валидная заявка уйдёт в канал из
`.env` — использовать staging-бота и тестовый канал.

## Что задаёт compose

- `app`/`worker` получают переменные **явно**, без `env_file: .env`: в их
  окружение не попадают `POSTGRES_PASSWORD`, `DATABASE_URL` владельца и
  прочие админские секреты.
- `APP_DATABASE_URL` и `DATABASE_URL` для `app`/`worker` собираются из
  `POSTGRES_APP_PASSWORD` и указывают на роль `uyut_app`. `DATABASE_URL`
  оставлен для отката на образ до TD-006: старый код читает его и работает
  той же ролью.
- `HOST=0.0.0.0`, `PORT=3000`, `PUBLIC_DIR=/app/public`,
  `TRUST_PROXY=1`, `NODE_EXTRA_CA_CERTS=/certs/russian_trusted.pem`,
  `NODE_ENV=production` (можно переопределить).
- `migrate` — отдельный сервис, получающий только владельческий `DATABASE_URL`
  и `POSTGRES_APP_PASSWORD` (без `env_file`); запускается только явно. Он
  применяет миграции, создаёт/настраивает роль `uyut_app` и раздаёт права.
- CA монтируется read-only в `/certs/russian_trusted.pem`; в образ не
  копируется.
- Healthcheck `app` — `wget http://127.0.0.1:3000/api/health`, каждые 30 с.
- `nginx` стартует после healthy `app`; `restart: unless-stopped`.
- Наружу опубликованы только `80` и `443`; `app:3000` не публикуется.
- `./deploy/letsencrypt` монтируется в nginx read-only, `./deploy/certbot-www`
  — для ACME-челленджа. Оба каталога в `.gitignore`.
- `db` — `postgres:16-alpine`, данные в томе `pgdata`, healthcheck
  `pg_isready`. Порт публикуется только на `127.0.0.1`
  (`POSTGRES_PORT`, по умолчанию `5432`), наружу БД не доступна.
  `deploy/postgres/init/01-test-db.sh` при первом создании тома создаёт
  тестовую БД `POSTGRES_TEST_DB` (`uyut_test`).
- `app` получает `APP_DATABASE_URL`/`DATABASE_URL` от compose с хостом
  `db:5432` и ролью `uyut_app`; строки в `.env` с `127.0.0.1` нужны скриптам
  на хосте. Владельческий `DATABASE_URL` в контейнер `app` не попадает.
- `worker` использует тот же образ `uyut-app:${IMAGE_TAG:-latest}`, но
  запускается командой `node apps/worker/index.js`. Он стартует после healthy
  `db`, получает `APP_DATABASE_URL`, CA и MAX-переменные; владельческих
  секретов БД в его окружении нет. Без `MAX_BOT_TOKEN`/`MAX_CHAT_ID` worker
  завершается на старте, не забирая события в `dead`. Healthcheck —
  `node apps/worker/cli.js health` (US-23/T-03): БД и свежесть heartbeat в
  таблице `worker_heartbeats`.
- Сервис `migrate` с профилем `tools` в обычном `up` не стартует; запускается
  явно (`docker compose --profile tools run --rm --no-deps migrate`).
- Сервис `certbot` с профилем `tools` в обычном `up` не стартует; запускается
  явно (`docker compose run --rm certbot ...`).
- `stop_grace_period: 30s` — `app` завершает активные запросы, `worker` —
  текущую пачку outbox.
- Образ тегируется `uyut-app:${IMAGE_TAG:-latest}` и общий для
  `app`/`worker`/`migrate`/`seed`; rollback — по тегу.

## PostgreSQL

Локально и на сервере БД поднимается сервисом `db`:

```bash
docker compose up -d --wait db
docker compose --profile tools run --rm --no-deps migrate
docker compose --profile tools run --rm --no-deps seed
TEST_DATABASE_URL=postgres://uyut:change-me@127.0.0.1:5432/uyut_test npm run test:db
```

- `DATABASE_URL` — рабочая БД владельцем; `APP_DATABASE_URL` — рабочая БД
  ролью `uyut_app`; `TEST_DATABASE_URL` — тестовая БД. Все строки в `.env`
  смотрят на `127.0.0.1:${POSTGRES_PORT:-5432}`.
- `DATABASE_URL` нужен миграциям и тестам на хосте; API/worker читают
  `APP_DATABASE_URL` (в compose обе переменные указывают на `uyut_app`).
- Миграции на сервере запускаются сервисом `migrate` внутри образа `app`
  (там есть `packages/core` и `pg`), а не через host-Node. Пароль роли
  приложения выставляет `db:migrate` из `POSTGRES_APP_PASSWORD`.
- Сид каталога услуг — сервис `seed` того же образа; он идемпотентен и читает
  `content/workshops.json`, который теперь копируется в образ. Повторный
  запуск не перезаписывает правки владельца, а печатает расхождения.
- Тестовая БД создаётся init-скриптом только при первом создании тома
  `pgdata`. Если том уже был создан без неё, выполнить
  `docker compose exec db sh -c 'createdb -U "$POSTGRES_USER" "$POSTGRES_TEST_DB"'`
  или пересоздать том (удалит данные).
- `ALLOW_DB_RESET=1 npm run db:reset` пересоздаёт схему `public`; без явного
  флага команда отказывается работать.
- Порт `5432` публикуется только на loopback (сознательный компромисс для
  миграций и `test:db` с хоста). Бэкап и восстановление порт не используют:
  они ходят через `docker compose exec` (TD-003).

## Роли PostgreSQL (TD-006)

- `POSTGRES_USER` — владелец схемы: миграции (`migrate`) и бэкапы.
- `uyut_app` — роль API/worker: только DML на данные, без владения таблицами,
  DDL и возможности отключить append-only триггеры. Пароль — из
  `POSTGRES_APP_PASSWORD`, в SQL-файлах приложения его нет; при
  `log_statement=all` PostgreSQL запишет `ALTER ROLE ... PASSWORD` в
  серверный лог (на время миграции этот режим не включать).
- Роль создаёт и настраивает `db:migrate` (миграции `0011`/`0012` +
  идемпотентный провижининг): снимает ранее выданные лишние права, выдаёт DML,
  а критичные триггеры читают `public.*` с `search_path = pg_catalog`, чтобы
  временная таблица не подменила политику/историю. Владельческих
  `POSTGRES_PASSWORD`/`DATABASE_URL` в окружении `app`/`worker` нет.

Одноразовый переход на прод-БД после сборки нового образа, **до**
переключения `app`/`worker`:

```bash
# 1. Сгенерировать URL-безопасный пароль и добавить в .env:
#    POSTGRES_APP_PASSWORD=<64 hex>
#    APP_DATABASE_URL=postgres://uyut_app:<пароль>@127.0.0.1:5432/uyut
# 2. Применить миграции и выдать пароль/права роли (тот же образ, что у релиза;
#    если релиз собран без тега — IMAGE_TAG=latest):
cd /<project-dir>
TAG=$(git rev-parse --short HEAD)
IMAGE_TAG=$TAG docker compose --profile tools run --rm --no-deps migrate
# 3. Пересоздать app/worker с новым окружением:
IMAGE_TAG=$TAG docker compose up -d --force-recreate --no-deps app worker
# 4. Проверить:
docker compose exec app node packages/core/src/db/cli.js whoami
# {"user":"uyut_app","superuser":"off"}
docker compose exec app sh -c 'test -z "${POSTGRES_PASSWORD:-}" && echo owner-credentials-absent'
```

Откат образа до TD-006 безопасен: `app`/`worker` по-прежнему получают
`DATABASE_URL`, указывающий на `uyut_app`, а старый код читает именно его.
Если меняли `POSTGRES_APP_PASSWORD`, после `migrate` пересоздайте `app` и
`worker`, чтобы они получили новый пароль.

## Бэкапы PostgreSQL

`deploy/backup.sh` делает ежедневный логический бэкап: `pg_dump` из контейнера
`db`, сжатие (`-Fc -Z 9`), шифрование AES-256-CBC (`openssl`, PBKDF2),
проверку архива через `pg_restore --list`, retention и метаданные. RPO — 24
часа, RTO — 4 часа для логических сбоев и порчи данных. Отказ всего VDS теряет
и прод, и бэкапы: это принятый риск, отдельной защиты от отказа сервера в R1
нет.

Почему `docker compose exec`: дамп идёт по локальному сокету внутри `db`,
`POSTGRES_USER`/`POSTGRES_DB`/`POSTGRES_PASSWORD` берутся из env контейнера, а
не из аргументов на хосте: пароля и `DATABASE_URL` нет в `ps` и логах; порт
`5432` для бэкапа не нужен (TD-003).

### Настройка (один раз)

1. Каталог на отдельном диске/разделе VDS и ключ шифрования. Каталог — `700`,
   ключ — `600`, владелец — тот, от кого работает cron (обычно root). Ключ —
   не короче 32 символов (документированный вариант — 64 hex-символа):

   ```bash
   sudo install -d -m 700 /mnt/backups/uyut
   sudo install -d -m 700 /etc/uyut
   sudo sh -c 'openssl rand -hex 32 > /etc/uyut/backup.key'
   sudo chmod 600 /etc/uyut/backup.key
   ```

   Скрипт откажется работать, если ключ короче/пустой, содержит больше одной
   непустой строки (OpenSSL читает только первую), читается группой или
   остальными либо принадлежит другому пользователю. Если `BACKUP_DIR`
   оказался на том же устройстве, что проект **или данные PostgreSQL**
   (например, забыли смонтировать отдельный диск, а Docker data root лежит
   рядом), запуск по умолчанию падает: бэкап не переживёт отказ диска и может
   заполнить ФС. Если устройство данных PostgreSQL определить не удалось,
   запуск тоже падает: проверка не считается выполненной. Для локальной
   проверки это можно явно разрешить переменными окружения
   `BACKUP_ALLOW_SAME_DEVICE=1` и `BACKUP_ALLOW_UNKNOWN_DB_DEVICE=1` (в `.env`
   они не читаются, чтобы локальный флаг не уехал в production-cron).

   Ключ и каталог бэкапов в git не попадают (`.gitignore`). Храните копию
   ключа вне VDS у `owner`: без него бэкапы не расшифровать (ротация — TD-028).

2. Cron от root. Блокировка от параллельного запуска — внутри скрипта
   (`flock`), внешний `flock` не нужен:

   ```cron
   # /etc/cron.d/uyut-backup
   SHELL=/bin/bash
   PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
   17 3 * * * root cd /srv/uyut && BACKUP_DIR=/mnt/backups/uyut BACKUP_ENCRYPTION_KEY_FILE=/etc/uyut/backup.key ./deploy/backup.sh >>/var/log/uyut-backup.log 2>&1
   ```

   `BACKUP_RETENTION_DAYS` (по умолчанию `30`) задаёт срок хранения. Для
   journald вместо файла можно завернуть запуск в `systemd-cat`; сама логика
   от планировщика не зависит.

   На VDS с одним диском (принятый риск TD-034, решение 2026-12-05) в cron
   дополнительно задаётся `BACKUP_ALLOW_SAME_DEVICE=1` — только через
   env/cron, не через `.env`. При подключении второго диска флаг убирается.

3. Первый запуск и проверка:

   ```bash
   cd /srv/uyut
   sudo BACKUP_DIR=/mnt/backups/uyut \
     BACKUP_ENCRYPTION_KEY_FILE=/etc/uyut/backup.key ./deploy/backup.sh
   sudo ls -l /mnt/backups/uyut
   sudo cat /mnt/backups/uyut/last-status.json
   ```

   Успешный запуск печатает `backup: ok ... size=... duration=... sha256=...`
   и возвращает `0`.

### Что создаётся

| Файл | Назначение |
|---|---|
| `uyut-<UTC>-<pid>.dump.enc` | Зашифрованный `pg_dump` (custom format, сжатие) |
| `uyut-<UTC>-<pid>.dump.enc.json` | Метаданные: статус, даты, длительность, размер, sha256, имя файла |
| `last-status.json` | Последний запуск: `ok`/`failed`, код выхода, код ошибки, размер, длительность |
| `last-success.epoch` | Unix-время последнего успешного бэкапа |
| `backup.prom` | Prometheus textfile: успех, код выхода, длительность, размер, возраст успеха — для US-23/T-04. Путь можно вынести через `BACKUP_METRICS_FILE`, права — `BACKUP_METRICS_MODE` (по умолчанию `600`) |
| `.backup.lock` | Блокировка от параллельного запуска |

Retention удаляет только `uyut-*.dump.enc` и их `.json` старше
`BACKUP_RETENTION_DAYS` по `mtime`; ключ, статусы, метрики и только что
созданный бэкап не трогает. Ведущие нули нормализуются (`030` = 30 дней,
`08` = 8 дней); нечисловое значение и `< 1` — ошибка запуска, а не удаление
всего каталога. Ошибка `find`/`rm` в retention тоже даёт ненулевой код, чтобы
старые ПДн не оставались «молча».

### Ошибки и метрика

Любая ошибка (нет/слабый ключ, слабые права, тот же диск, `pg_dump`,
повреждённый архив, retention) возвращает ненулевой код, пишет
`last-status.json` со `status: failed` и `error`, обновляет `backup.prom`
(`uyut_backup_last_run_success 0`). Cron сохраняет код выхода и лог;
`last-success.epoch` при ошибке не меняется.

`backup.prom` пишется только при запуске, поэтому `uyut_backup_last_success_age_seconds`
— возраст на момент запуска. Алерт «бэкапа нет» в US-23/T-04 должен строиться
по `time() - uyut_backup_last_success_timestamp_seconds` и staleness
`uyut_backup_last_run_timestamp_seconds`, а не по сохранённому `age`. Если диск
бэкапов заполнен и метрика не обновилась, staleness как раз покажет проблему.
Стандартный node_exporter не прочитает файл внутри каталога `700`; для
textfile collector задайте `BACKUP_METRICS_FILE` вне каталога бэкапов и
`BACKUP_METRICS_MODE=644` (или читайте метрику от root). Параллельный запуск
завершается кодом `75` и не затирает состояние.

Секреты в лог и `ps` не попадают: `pg_dump` получает `POSTGRES_*` внутри
контейнера, ключ передаётся OpenSSL только через `-pass file:`. В лог пишутся
имя файла, размер, длительность и sha256 — без ПДн.

### Расшифровка и восстановление

Штатный путь — `deploy/restore.sh`: он сверяет sha256 с метаданными и возраст
бэкапа (≤ 24 ч), расшифровывает архив, восстанавливает его во **временную** БД
внутри контейнера `db`, прогоняет smoke (миграции, заявки, история, аудит,
outbox) и удаляет временную БД и расшифрованный файл. Прод-БД не затрагивается;
в отчёте только счётчики, без ПДн.

```bash
cd /srv/uyut
sudo BACKUP_DIR=/mnt/backups/uyut \
  BACKUP_ENCRYPTION_KEY_FILE=/etc/uyut/backup.key ./deploy/restore.sh
# конкретный файл — первым аргументом; бэкап старше 24 ч — RESTORE_MAX_AGE_HOURS=0
```

Результат: `last-restore.json` (отчёт), `restore-history.jsonl` (журнал всех
запусков), `restore.prom` (метрика для US-23/T-04). Ошибка восстановления —
блокирующий инцидент: ненулевой код, `status: failed`, разбор по
[runbook](restore-runbook.md#5-ошибки-и-действия).

Ручная расшифровка (если скрипт недоступен) — сначала сверить sha256 с
метаданными: это ловит повреждение файла при копировании/хранении.

```bash
sha256sum /mnt/backups/uyut/uyut-....dump.enc   # сравнить с .dump.enc.json
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
  -pass file:/etc/uyut/backup.key \
  -in /mnt/backups/uyut/uyut-....dump.enc > /tmp/uyut.dump
```

Параметры шифрования (`aes-256-cbc`, `-pbkdf2`, `-iter 200000`) должны
совпадать с `deploy/backup.sh`. CBC без MAC — осознанный компромисс T-01:
sha256 и `pg_restore --list` ловят повреждение, но не подмену (TD-029).
Расшифрованный дамп содержит ПДн: права `600`, не копировать с VDS, удалить
после проверки. Полное восстановление прод-БД — только по
[runbook](restore-runbook.md#4-полное-восстановление-прод-бд-крайняя-мера):
сначала проверка на временной БД.

### Еженедельный restore-test

Бэкап без проверки восстановления не считается рабочим. `restore.sh`
запускается еженедельно по cron и пишет журнал:

```cron
# /etc/cron.d/uyut-restore
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
30 4 * * 1 root cd /srv/uyut && BACKUP_DIR=/mnt/backups/uyut BACKUP_ENCRYPTION_KEY_FILE=/etc/uyut/backup.key ./deploy/restore.sh >>/var/log/uyut-restore.log 2>&1
```

Норма: `last-restore.json` — `ok`, `backup_age_seconds` ≤ 86400,
`duration_seconds` ≤ 14400 (`rto_ok: 1`), `restore_db_dropped: 1`. Плановые
проверки и действия при отклонениях — в [runbook](restore-runbook.md).
Установка cron на VDS и первый плановый запуск фиксируются в журнале
владельца (дата, результат, код выхода).

### Проверки

- integration: `npm run test:backup` (нужны Docker, `openssl`, `flock`) —
  поднимает временный PostgreSQL, делает реальный `pg_dump`, проверяет
  расшифровку и `pg_restore --list`, метаданные и права, retention (включая
  `00`/`000`, `030`/`08` по mtime), повторный и параллельный запуск, ошибку
  compose и реальный сбой `pg_dump`, пустой/короткий ключ и ключ с пустой
  первой строкой, `.env` с кавычками/CR, отсутствие ключа/пароля/
  `DATABASE_URL` в выводе, падение `find` в retention. Отдельный тест —
  fail-closed, когда `BACKUP_DIR` и данные PostgreSQL на одном устройстве, а
  проект на другом, и когда устройство данных БД не определяется. CI запускает
  шаг после `test:db`.
- manual: первый запуск, повторный запуск, остановленный `db` (ошибка видна,
  код ненулевой), старый файл в каталоге (удаляется retention), установка и
  первый плановый запуск cron на VDS с записью результата в runbook T-02.
- integration: `npm run test:restore` — настоящие миграции и сид во временном
  PostgreSQL, `backup.sh` → `restore.sh`, smoke и отчёт, удаление временной БД
  и расшифрованного дампа, повреждённый архив (`sha_mismatch`), неверный ключ,
  старый бэкап (`stale_backup` и `RESTORE_MAX_AGE_HOURS=0`), отсутствие
  метаданных, пустой каталог, lock (`75`), остановленная БД, отсутствие ПДн и
  секретов в выводе. CI запускает шаг после `test:backup`.
- security: права `700/600`; ключ не в git; ключа, пароля и `DATABASE_URL` нет
  в выводе; во время запуска `ps -eo args | grep -E 'pg_dump|openssl'` не
  содержит ключа/пароля (host-`ps`, manual на VDS); при слабом/многострочном
  ключе или том же диске запуск падает.
- edge case «диск заполнен»: дамп падает, partial удаляется, cron получает
  ненулевой код, staleness-метрика не обновляется; полный сценарий — учения
  US-23/T-06.

## Retention (US-24/T-02)

Сроки хранения — в таблице `retention_policy` (миграция `0010`), исполняет
джоба `apps/worker/cli.js retention`. По умолчанию dry-run:

```bash
docker compose exec -T worker node apps/worker/cli.js retention
docker compose exec -T worker node apps/worker/cli.js retention --apply
```

Cron на VDS — ежедневно после бэкапа, файл
`/etc/cron.d/uyut-retention` (root, `644`):

```cron
10 4 * * * root cd /srv/uyut && docker compose exec -T worker \
  node apps/worker/cli.js retention --apply >>/var/log/uyut-retention.log 2>&1
```

Файловые логи `uyut-*.log` — 30 дней:

```bash
install -o root -g root -m 644 deploy/logrotate/uyut /etc/logrotate.d/uyut
```

Логи контейнеров — systemd-journald (`driver: journald` в compose), срок
30 дней задаёт drop-in:

```bash
install -D -m 644 deploy/journald/uyut.conf /etc/systemd/journald.conf.d/uyut.conf
systemctl restart systemd-journald
```

`docker compose logs` с journald работает. Файловые `uyut-*.log` — logrotate.
Runbook — [`retention-runbook.md`](retention-runbook.md).

## nginx

- Все запросы, включая статику, проксируются в Node. Кэш, deny-list, MIME,
  404/405 живут только в `apps/api/app.js` и в nginx не дублируются.
- `client_max_body_size 64k`: Node сам проверяет 32 КБ и отвечает JSON.
- `error_page 413` и `502/504` отдают JSON по контракту API.
- `X-Forwarded-For` **перезаписывается** `$remote_addr`, а не дополняется:
  nginx — единственный прокси, иначе клиент подделает первый XFF и обойдёт
  rate limit.
- `Host`, `X-Forwarded-Proto`, `proxy_read_timeout 30s`.
- Docker DNS: `resolver 127.0.0.11 valid=10s` + `upstream ... resolve`
  (nginx ≥ 1.27.3, образ 1.28-alpine). При пересоздании `app` меняет IP,
  nginx подхватывает адрес без reload.
- `:80` отдаёт только `/.well-known/acme-challenge/` (webroot
  `/var/www/certbot`), всё остальное — `301` на
  `https://uyutengels.ru$request_uri`. Так `www` и IP приводятся к
  каноническому apex-домену.
- `:443` — TLS 1.2/1.3, HTTP/2, один сертификат на apex и `www`. `www`
  редиректится на apex: иначе Origin формы не совпадёт с
  `SITE_ORIGIN=https://uyutengels.ru` и `POST /api/feedback` получит `403`.
- Node отдельно настраивать не нужно: `TRUST_PROXY=1` и
  `X-Forwarded-Proto: https` уже заданы compose'ом и nginx; `SITE_ORIGIN`
  должен быть `https://uyutengels.ru`.

## TLS (Let's Encrypt)

Сертификат бесплатный, на 90 дней, продлевается автоматически. Домен и
`www` входят в один сертификат.

### Первичная выдача

1. Убедиться, что DNS уже указывает на VPS и **нет лишней `AAAA`-записи**:

   ```bash
   dig +short uyutengels.ru A
   dig +short uyutengels.ru AAAA   # пусто или IPv6 самого VDS
   dig +short www.uyutengels.ru A
   dig +short www.uyutengels.ru AAAA
   ```

   Если используется IPv6, `AAAA` должен указывать на адрес VDS (например,
   `2a04:ac00:4:c39:5054:ff:fe03:b2c1`), а порт `443` — быть открыт по IPv6.

2. Проверить `.env`: `SITE_ORIGIN=https://uyutengels.ru`,
   `NODE_ENV=production`; при желании `ACME_EMAIL=...`.
3. Запустить:

   ```bash
   ./deploy/init-letsencrypt.sh
   ```

Скрипт создаёт временный self-signed сертификат, поднимает nginx, отдаёт
ACME-челлендж через `:80`, получает сертификат и перезагружает nginx.
Файлы появляются в `deploy/letsencrypt/` (в git не попадают).

Проверка:

```bash
curl -I http://uyutengels.ru/            # 301 → https
curl -I https://uyutengels.ru/           # 200
curl -I https://www.uyutengels.ru/       # 301 → https://uyutengels.ru/
curl -s https://uyutengels.ru/api/health # status: ok
echo | openssl s_client -connect uyutengels.ru:443 -servername uyutengels.ru 2>/dev/null \
  | openssl x509 -noout -subject -dates
```

### Продление

Let's Encrypt продлевает за 30 дней до истечения. Нужен cron на хосте:

```bash
# /etc/cron.d/uyut-cert
17 3 * * * root flock -n /tmp/uyut-cert.lock /srv/uyut/deploy/renew-cert.sh >> /var/log/uyut-cert.log 2>&1
```

`renew-cert.sh` вызывает `certbot renew` и `nginx -s reload`. Проверить
вручную: `./deploy/renew-cert.sh` (без необходимости в продлении certbot
ничего не меняет).

### Если сайт не открывается

- `http://` отвечает, `https://` — `Connection refused`: не опубликован
  `443` или nginx не стартовал из-за отсутствующего сертификата. Смотреть
  `docker compose ps`, `docker compose logs nginx`.
- Браузер уходит на старый IPv6-хост: заменить `AAAA` на IPv6 самого VDS
  либо удалить их у регистратора. nginx уже слушает `[::]:80` и `[::]:443`;
  проверить, что Docker опубликовал IPv6: `ss -ltn | grep ':443'`.
- Браузер принудительно открывает `https://` из-за старого HSTS: после
  выдачи сертификата это перестаёт мешать; при необходимости очистить HSTS
  для домена в браузере.
- `403` при отправке формы: `SITE_ORIGIN` не совпадает с фактическим
  Origin. Для `www` стоит редирект на apex, `SITE_ORIGIN` должен быть
  `https://uyutengels.ru`.
- `curl -4` работает, `curl -6` — нет: это ожидаемо для IPv4-only VPS.

## MAX-бот

1. Владелец регистрирует бота, получает `MAX_BOT_TOKEN`.
2. Создаёт приватный канал.
3. Запускает `npm run max:chat-id` (или
   `docker compose exec app node apps/api/max-cli.js chat-id`), пока бот ещё не
   добавлен в канал.
4. Добавляет бота администратором с правом публикации. Команда печатает
   `chat_id` события `bot_added` с `is_channel: true`.
5. Прописывает `MAX_CHAT_ID` в `.env`.
6. Проверяет:

   ```bash
   docker compose exec app node apps/api/max-cli.js check
   docker compose exec app node apps/api/max-cli.js send-test
   ```

   В контейнере env уже задан compose'ом, отдельный `.env` внутри не нужен.

Ошибки: `401` — токен отозван/неверен; `403` — бот не администратор; `404` —
неверный `MAX_CHAT_ID`. Канал должен быть приватным, доступ — только у
руководителя.

Подробности API и очереди — в [`backend.md`](backend.md#клиент-max).

## Обновление production после git push

Рабочая копия на VDS — `/srv/uyut` (в примерах ниже `<project-dir>`).
Порядок:

1. Забрать изменения и убедиться, что рабочая копия чистая:

   ```bash
   cd /<project-dir>
   git status
   git pull
   git log -1 --oneline
   ```

   `.env`, `certs/`, `deploy/letsencrypt/` — локальные и в git не входят;
   `git pull` их не трогает.

2. Понять, что именно пересобирать:

   | Что изменилось | Что делать |
   |---|---|
   | `apps/api/**`, `apps/worker/**`, `package.json`, `package-lock.json`, `Dockerfile` | пересобрать `app` и `worker` |
   | `packages/core/**` | пересобрать образ, пересоздать `app`/`worker`, применить миграции |
   | `packages/max/**` | пересобрать образ и пересоздать `app`/`worker` |
   | `apps/web/index.html`, `apps/web/assets/**`, `apps/web/privacy.html`, `apps/web/consent.html`, `apps/web/consent-*.html`, `apps/web/user-agreement.html` | пересобрать `app` |
   | `deploy/postgres/**` | пересоздать `db` (init-скрипт — только на пустом томе) |
   | `deploy/nginx.conf`, `docker-compose.yml` | пересоздать `nginx` (и `app`/`worker`/`db`, если менялись env/образ) |
   | только `.env` | пересоздать `app` и `worker` (и `db`, если менялись `POSTGRES_*`) |
   | `certs/russian_trusted.pem` | пересоздать `app` и `worker` |
   | `docs/`, `tools/`, `deploy/*.sh`, `deploy/lib/**` | деплой не нужен |

   Скрипты `deploy/*.sh` и подключаемые `deploy/lib/**` исполняются с хоста
   из рабочей копии: достаточно `git pull`, пересборка образа не нужна.
   Статика и `apps/api` **вшиты в образ `app`** (`Dockerfile` копирует их
   в `/app/public` и `/app/apps/api`). Поэтому правки `apps/web/index.html` или
   `apps/web/assets/**` без пересборки `app` на сайте не появятся.

3. Пересобрать `app`, если менялись код, статика или зависимости:

   ```bash
   cd /<project-dir>
   TAG=$(git rev-parse --short HEAD)
   IMAGE_TAG=$TAG docker compose build app
   # Если в релизе есть новые миграции — до переключения app:
   IMAGE_TAG=$TAG docker compose --profile tools run --rm --no-deps migrate
   # Обновить каталог услуг; повторный запуск не перезаписывает правки владельца:
   IMAGE_TAG=$TAG docker compose --profile tools run --rm --no-deps seed
   IMAGE_TAG=$TAG docker compose up -d --no-deps app worker
   ```

   Сборка идёт **до** остановки старого контейнера: если build упал, прод
   продолжает работать на предыдущем образе. Тег `<sha>` нужен для отката.
   `migrate` использует тот же `IMAGE_TAG`; без него compose возьмёт
   `latest`, который может быть старым.

4. Если менялся только nginx/compose:

   ```bash
   docker compose up -d --force-recreate --no-deps nginx
   # если менялись .env, certs/ или docker-compose.yml:
   docker compose up -d --force-recreate app worker nginx
   ```

   `--no-deps` для nginx-only правок: не перезапускать `app` без причины.

   `--build` здесь не нужен: он заставляет BuildKit ходить в Docker Hub за
   метаданными `node:22-alpine` и может упасть по таймауту. Если образ `app`
   уже есть, compose использует его как есть.

5. Проверить после релиза:

   ```bash
   docker compose ps
   curl -I https://uyutengels.ru/
   curl -s https://uyutengels.ru/api/health
   docker compose logs --tail=50 app
   docker compose logs --tail=50 worker
   docker compose logs --tail=50 nginx
   ```

   Плюс smoke: открыть сайт, проверить три режима формы и отправить тестовую
   заявку в **тестовый** канал/бота.

6. Откат:

   ```bash
   docker image ls uyut-app
   IMAGE_TAG=<предыдущий sha> docker compose up -d --no-deps app worker
   ```

   Если сломался nginx-конфиг:

   ```bash
   git checkout <предыдущий-коммит> -- deploy/nginx.conf
   docker compose up -d --force-recreate nginx
   ```

   Старые образы `uyut-app:<sha>` не удалять — это точки отката.

   Откат проверен учением US-23/T-06 на реальных образах (старый образ на
   схеме с новой аддитивной миграцией: health/ready ok, форма принимает
   заявки, старые данные целы). Процедура и журнал — [`drills.md`](drills.md).

Compose останавливает старый контейнер **до** старта нового, поэтому два
отправителя MAX не сосуществуют и лимит 2 msg/s сохраняется без отдельного
drain-протокола. Цена — несколько секунд простоя (статика тоже идёт через
`app`) и потеря in-memory очереди при рестарте.

Если `docker compose build app` падает на
`load metadata for docker.io/library/node:22-alpine: DeadlineExceeded` — это
проблема сети/Docker Hub, а не кода. Проверить `docker image ls node:22-alpine`
и повторить сборку; для правок только в nginx/compose пересборка не нужна.
PHP-путь для отката больше не существует: форма работает только через Node/MAX, откат — по тегу образа `app`.

## Staging

Staging разворачивается из отдельного каталога с тем же compose-файлом и
своим `.env` (staging-бот, тестовый канал,
`SITE_ORIGIN=https://stage.uyutengels.ru`, отдельный DNS/TLS). Проект можно
изолировать именем:

```bash
docker compose -p uyut-stage up -d --build
```

Проверка: `max:check`, `send-test` в тестовый канал, три режима формы со
staging-страницы. Только после этого — production.

## Production-cutover

Порядок переключения на новый стек:

1. DNS: `A` для `uyutengels.ru` и `www` → IP VPS; `AAAA` удалить, если у
   VPS нет IPv6. Дождаться истечения TTL старых записей.
2. Поднять compose на VPS рядом, заполнить `.env`
   (`SITE_ORIGIN=https://uyutengels.ru`, `NODE_ENV=production`).
3. Проверить health, `max:check`, `max:send-test` в **тестовый** канал.
4. Убедиться, что `80`/`443` свободны, и выполнить
   `./deploy/init-letsencrypt.sh`.
5. Smoke на production: `http → https`, `www → apex`, три режима формы,
   ошибки API, статика.
6. Отправить тестовое событие в **канал руководителя** и убедиться, что оно
   пришло.
7. Юридические тексты `apps/web/privacy.html`/`consent.html`/`user-agreement.html`
   подтверждены владельцем 2026-12-06 (US-24/T-01, версия `2026-12-06`): они
   описывают хранение заявок в PostgreSQL на VDS в РФ, сроки и передачу
   уведомления через MAX. Архивные редакции — `consent-<version>.html`.
   **Публикация текстов разрешена после выката US-24/T-02** (автоматический
   retention, выкачен 2026-12-06). US-24/T-03 (отзыв/удаление) вынесен из R1
   решением владельца 2026-12-06: до его реализации `owner` обрабатывает
   обращения вручную по e-mail из текстов; пункт помечен «не забыть закрыть» —
   [`RELEASE-1.md`](booking/RELEASE-1.md#12-отложено-из-r1-не-забыть-закрыть).

## Мониторинг и логи

```bash
docker compose logs -f app worker
docker compose ps
```

- `/api/health` → `maxConfigured`, `queueDepth` (в API всегда 0, очередь — в
  outbox worker), `activeRequests`, `draining`.
- `/api/ready` (US-23/T-03) → `ok`/`degraded`/`failing` по проверкам БД,
  миграций, heartbeat worker и outbox; `failing` → `503`. Контракт и коды —
  в [`backend.md`](backend.md#readiness-us-23t-03). Пустая очередь — норма,
  отсутствие событий само по себе не сбой.
- Healthcheck `worker` — `node apps/worker/cli.js health` каждые 30 с:
  БД + свежесть собственного heartbeat; `failing` → unhealthy.
- Алерты (US-23/T-05): `deploy/alerts.sh` по cron каждые 5 минут — БД,
  worker/outbox, MAX 401/403, диск, бэкап/восстановление, ошибки аудита.
  Каналы: рабочая группа MAX (через outbox `alert.raised`, при мёртвой
  БД/worker — напрямую) и Telegram разработчика (всегда напрямую).
  Анти-шум: cooldown 6 ч, повтор только при сохраняющейся проблеме,
  «✅ Восстановлено». Коды, пороги, установка cron и план при отказе VDS —
  в [`alerts-runbook.md`](alerts-runbook.md). Метрики контура —
  `/var/lib/uyut-alerts/alerts.prom`, лог — `/var/log/uyut-alerts.log`.
- `docker compose ps` — `app` healthy, `worker` healthy, без частых restarts.
- После каждого деплоя — ручное тестовое событие в канал; тест алертов —
  `ALERT_SEND_TEST=<код>` в тестовый чат (runbook, раздел 5).
- PII в логах нет: сервер пишет только класс/код события; алерты — только
  технические коды и счётчики.

Cron алертов (устанавливается один раз, см.
[`alerts-runbook.md`](alerts-runbook.md#5-установка-и-настройка-один-раз-vds)):

```cron
# /etc/cron.d/uyut-alerts
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
*/5 * * * * root cd /srv/uyut && ./deploy/alerts.sh >>/var/log/uyut-alerts.log 2>&1
```

Перед установкой: `METRICS_TOKEN` в `.env` (пересоздать app/worker),
`TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID` для канала разработчика.

## Ограничения

- Платформа PostgreSQL и outbox готовы, публичная форма сохраняет заявку в БД
  (US-02/T-05), а в MAX её доставляет worker из outbox. Если
  `APP_DATABASE_URL` не задан, статика и health работают, а приём заявок
  отвечает `503`.
- HTTP-слой не ретраит запись в БД: при ошибке пользователь получает `503` и
  может повторить сам; повторная отправка с тем же `Idempotency-Key` не создаёт
  вторую заявку. Worker повторяет события из outbox; остаточный риск дубля
  после рестарта описан в `TD-020`.
- Хранение заявок требует согласованных формулировок
  `apps/web/privacy.html`/`apps/web/consent.html` (US-02, US-24).

## Проверено локально (2026-11-29)

Образ `uyut-app:smoke` собран из текущего дерева; на тот момент (без TLS)
`docker compose up -d` — `app` healthy, наружу только nginx `:80`. Проверено: `/` и `/api/health` →
`200` (`maxConfigured: true`); исходники и `content` в образ не попали;
`/docs`, `/tools`, `.env`, `*.php`, исходники → `404`;
API — `400/403/405/413/415/422` JSON; остановленный `app` → `503` JSON.
`max:check` с реальным токеном: бот и канал доступны, `is_admin: true`.

TLS-конфигурация проверена 2026-12-01 с временным self-signed сертификатом:
`http → 301 https`, `www → 301 apex`, HTTP/2 `200`, ACME-челлендж `200`,
`/api/health` по TLS, `403` JSON на чужой Origin, `/docs` → `404`. Реальная
выдача Let's Encrypt выполняется на VDS при доступном DNS.
