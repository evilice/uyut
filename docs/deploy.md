# Деплой и эксплуатация

Сайт разворачивается как `docker compose`: nginx принимает все запросы и
проксирует их в `app` (Node), который отдаёт статику и API. Порт `app` наружу
не публикуется. MAX-события уходят исходящими соединениями из `app`.

## Файлы

| Файл | Назначение |
|---|---|
| `Dockerfile` | Образ `node:22-alpine`: `server/*.js` и публичные файлы |
| `.dockerignore` | Не пускает в образ секреты, CA, тесты, docs, tools, legacy PHP |
| `docker-compose.yml` | Сервисы `nginx`, `app`, `certbot`, healthcheck, монтирование CA и TLS |
| `deploy/nginx.conf` | `:80` → ACME/redirect, `:443` TLS, reverse proxy, JSON-ошибки API, перезапись `X-Forwarded-For` |
| `deploy/init-letsencrypt.sh` | Первичная выдача сертификата Let's Encrypt и запуск HTTPS |
| `deploy/renew-cert.sh` | Продление сертификата и reload nginx (по cron) |
| `.env.example` | Образец конфигурации |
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
- На хосте рядом с `docker-compose.yml`: `.env` (права 600) и
  `certs/russian_trusted.pem`.

## Первый запуск

```bash
cp .env.example .env
# заполнить MAX_BOT_TOKEN, MAX_CHAT_ID, SITE_ORIGIN=https://uyutengels.ru,
# NODE_ENV=production; при желании ACME_EMAIL
# положить CA в certs/russian_trusted.pem
docker compose config -q
./deploy/init-letsencrypt.sh          # сборка, сертификат, HTTPS
curl https://uyutengels.ru/api/health
```

`init-letsencrypt.sh` создаёт временный self-signed сертификат (иначе nginx
не стартует), поднимает стек, получает настоящий сертификат и перезагружает
nginx. Повторный запуск безопасен — существующий сертификат не
перевыпускается. Для проверки на staging-лимитах: `ACME_STAGING=1
./deploy/init-letsencrypt.sh`, затем повторить без переменной.

Проверить:

- `docker compose ps` — `app` healthy, наружу только nginx `:80` и `:443`;
- `curl -I http://<host>/` → `301` на `https://uyutengels.ru/`;
- `curl -I https://uyutengels.ru/` → `200` и `index.html`;
- `/api/health` → `200`, `maxConfigured: true`;
- `/docs`, `/tools`, `.env`, `send.php`, `mail-settings.php` → `404`;
- ошибки API `400/403/405/413/415/422` — JSON, не HTML;
- остановленный `app` → `POST /api/feedback` → `503` JSON.

Локально форму удобнее проверять через `npm run dev` (Node на
`127.0.0.1:8899`), а не через compose: nginx теперь всегда редиректит на
HTTPS. Если проверять через compose, валидная заявка уйдёт в канал из
`.env` — использовать staging-бота и тестовый канал.

## Что задаёт compose

- `env_file: .env` — секреты и общие настройки.
- Поверх `.env`: `HOST=0.0.0.0`, `PORT=3000`, `PUBLIC_DIR=/app/public`,
  `TRUST_PROXY=1`, `NODE_EXTRA_CA_CERTS=/certs/russian_trusted.pem`,
  `NODE_ENV=production` (можно переопределить).
- CA монтируется read-only в `/certs/russian_trusted.pem`; в образ не
  копируется.
- Healthcheck `app` — `wget http://127.0.0.1:3000/api/health`, каждые 30 с.
- `nginx` стартует после healthy `app`; `restart: unless-stopped`.
- Наружу опубликованы только `80` и `443`; `app:3000` не публикуется.
- `./deploy/letsencrypt` монтируется в nginx read-only, `./deploy/certbot-www`
  — для ACME-челленджа. Оба каталога в `.gitignore`.
- Сервис `certbot` с профилем `tools` в обычном `up` не стартует; запускается
  явно (`docker compose run --rm certbot ...`).
- `stop_grace_period: 30s` — Node успевает завершить активные запросы.
- Образ тегируется `uyut-app:${IMAGE_TAG:-latest}`; rollback — по тегу.

## nginx

- Все запросы, включая статику, проксируются в Node. Кэш, deny-list, MIME,
  404/405 живут только в `server/app.js` и в nginx не дублируются.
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
17 3 * * * root flock -n /tmp/uyut-cert.lock /opt/uyut/deploy/renew-cert.sh >> /var/log/uyut-cert.log 2>&1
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
   `docker compose exec app node server/max-cli.js chat-id`), пока бот ещё не
   добавлен в канал.
4. Добавляет бота администратором с правом публикации. Команда печатает
   `chat_id` события `bot_added` с `is_channel: true`.
5. Прописывает `MAX_CHAT_ID` в `.env`.
6. Проверяет:

   ```bash
   docker compose exec app node server/max-cli.js check
   docker compose exec app node server/max-cli.js send-test
   ```

   В контейнере env уже задан compose'ом, отдельный `.env` внутри не нужен.

Ошибки: `401` — токен отозван/неверен; `403` — бот не администратор; `404` —
неверный `MAX_CHAT_ID`. Канал должен быть приватным, доступ — только у
руководителя.

Подробности API и очереди — в [`backend.md`](backend.md#клиент-max).

## Релиз и rollback

```bash
IMAGE_TAG=<sha> docker compose build app
IMAGE_TAG=<sha> docker compose up -d --no-deps app
```

Compose останавливает старый контейнер **до** старта нового, поэтому два
отправителя MAX не сосуществуют и лимит 2 msg/s сохраняется без отдельного
drain-протокола. Цена — несколько секунд простоя (статика тоже идёт через
`app`) и потеря in-memory очереди при рестарте.

Откат:

```bash
IMAGE_TAG=<предыдущий sha> docker compose up -d --no-deps app
```

Предыдущие образы не удалять (`docker image ls uyut-app`). После старта:
`/api/health` → smoke → тестовое событие. PHP-rollback не восстанавливает
доставку заявок: старый шлюз закрыт.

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
2. Не трогать live Apache/PHP-корень. Поднять compose на VPS рядом,
   заполнить `.env` (`SITE_ORIGIN=https://uyutengels.ru`,
   `NODE_ENV=production`).
3. Проверить health, `max:check`, `max:send-test` в **тестовый** канал.
4. Убедиться, что `80`/`443` свободны, и выполнить
   `./deploy/init-letsencrypt.sh`. При ошибке — вернуть Apache.
5. Smoke на production: `http → https`, `www → apex`, три режима формы,
   ошибки API, статика.
6. Отправить тестовое событие в **канал руководителя** и убедиться, что оно
   пришло.
7. Юридические тексты `privacy.html`/`consent.html` подтверждены владельцем
   2026-11-29; перед cutover проверить, что они описывают передачу через MAX,
   а не `send.php`/почту.
8. Только после успешного smoke удалить `server/legacy/send.php`,
   `mail-settings.php`, корневой `.htaccess`, `ИНСТРУКЦИЯ_REG_RU.txt`.
   Apache больше не раздаёт статику.

## Мониторинг и логи

```bash
docker compose logs -f app
docker compose ps
```

- `/api/health` → `maxConfigured`, `queueDepth`, `activeRequests`, `draining`.
- Алерты: 5xx и повторяющиеся `401/403` в логах.
- `docker compose ps` — healthy и отсутствие частых restarts.
- После каждого деплоя — ручное тестовое событие в канал.
- PII в логах нет: сервер пишет только класс/код события.

## Ограничения

- Заявки не сохраняются в БД. Очередь MAX — в памяти процесса; при
  рестарте/падении ожидающие события теряются.
- Автоматического retry нет: при сетевой ошибке или `503` пользователь может
  повторить, возможен дубль события.
- Если понадобится хранение заявок, это отдельный сервис `db` (postgres +
  том, без портов наружу), `DATABASE_URL` только у `app`. Потребуется
  изменить контракт (хранение ПДн) и согласовать новые формулировки
  `privacy.html`/`consent.html`.

## Проверено локально (2026-11-29)

Образ `uyut-app:smoke` собран из текущего дерева; на тот момент (без TLS)
`docker compose up -d` — `app` healthy, наружу только nginx `:80`. Проверено: `/` и `/api/health` →
`200` (`maxConfigured: true`); исходники и `assets/data` в образ не попали;
`/docs`, `/tools`, `.env`, `send.php`, `mail-settings.php`, исходники → `404`;
API — `400/403/405/413/415/422` JSON; остановленный `app` → `503` JSON.
`max:check` с реальным токеном: бот и канал доступны, `is_admin: true`.

TLS-конфигурация проверена 2026-12-01 с временным self-signed сертификатом:
`http → 301 https`, `www → 301 apex`, HTTP/2 `200`, ACME-челлендж `200`,
`/api/health` по TLS, `403` JSON на чужой Origin, `/docs` → `404`. Реальная
выдача Let's Encrypt выполняется на VDS при доступном DNS.
