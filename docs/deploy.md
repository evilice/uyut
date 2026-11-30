# Деплой и эксплуатация

Сайт разворачивается как `docker compose`: nginx принимает все запросы и
проксирует их в `app` (Node), который отдаёт статику и API. Порт `app` наружу
не публикуется. MAX-события уходят исходящими соединениями из `app`.

## Файлы

| Файл | Назначение |
|---|---|
| `Dockerfile` | Образ `node:22-alpine`: `server/*.js` и публичные файлы |
| `.dockerignore` | Не пускает в образ секреты, CA, тесты, docs, tools, legacy PHP |
| `docker-compose.yml` | Сервисы `nginx` и `app`, healthcheck, монтирование CA |
| `deploy/nginx.conf` | Reverse proxy, JSON-ошибки API, перезапись `X-Forwarded-For` |
| `.env.example` | Образец конфигурации |
| `certs/russian_trusted.pem` | CA Минцифры; в git не попадает |

## Требования

- VPS с SSH, Docker Engine и compose plugin.
- DNS домена (и отдельного staging-домена).
- TLS-сертификаты домена: production требует `https`, иначе Origin-проверка
  отклоняет отправку формы (`403`).
- MAX-бот зарегистрирован, токен получен; канал руководителя создан, бот
  добавлен администратором с правом публикации.
- `MAX_CHAT_ID` получен через `npm run max:chat-id`.
- На хосте рядом с `docker-compose.yml`: `.env` (права 600) и
  `certs/russian_trusted.pem`.

## Первый запуск

```bash
cp .env.example .env
# заполнить MAX_BOT_TOKEN, MAX_CHAT_ID, SITE_ORIGIN
# положить CA в certs/russian_trusted.pem
docker compose config -q
docker compose up -d --build
curl http://127.0.0.1/api/health
```

Проверить:

- `docker compose ps` — `app` healthy, наружу только nginx `:80`;
- `curl http://<host>/` отдаёт `index.html`;
- `/api/health` → `200`, `maxConfigured: true`;
- `/docs`, `/tools`, `.env`, `send.php`, `mail-settings.php` → `404`;
- ошибки API `400/403/405/413/415/422` — JSON, не HTML;
- остановленный `app` → `POST /api/feedback` → `503` JSON.

`NODE_ENV=development docker compose up -d` позволяет проверить форму без
TLS через nginx. Осторожно: валидная заявка уйдёт в канал из `.env` — для
локальных проверок использовать staging-бота и тестовый канал.

## Что задаёт compose

- `env_file: .env` — секреты и общие настройки.
- Поверх `.env`: `HOST=0.0.0.0`, `PORT=3000`, `PUBLIC_DIR=/app/public`,
  `TRUST_PROXY=1`, `NODE_EXTRA_CA_CERTS=/certs/russian_trusted.pem`,
  `NODE_ENV=production` (можно переопределить).
- CA монтируется read-only в `/certs/russian_trusted.pem`; в образ не
  копируется.
- Healthcheck `app` — `wget http://127.0.0.1:3000/api/health`, каждые 30 с.
- `nginx` стартует после healthy `app`; `restart: unless-stopped`.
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
- На production-cutover добавляется `listen 443 ssl`, сертификаты монтируются
  в контейнер nginx, `80` редиректит на `https`. Без TLS форма в
  production-режиме получает `403` (Origin `http` ≠ https `SITE_ORIGIN`).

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

Сейчас **не выполнен**: нужен VPS, staging и TLS. Порядок, когда
инфраструктура готова:

1. Не трогать live Apache/PHP-корень. Поднять compose рядом.
2. Проверить health, `max:check`, `max:send-test` в **тестовый** канал.
3. Переключить `80`/`443` на nginx compose (остановить Apache или убрать его
   с портов). При ошибке — вернуть Apache.
4. Smoke на production: три режима формы, ошибки API, статика.
5. Отправить тестовое событие в **канал руководителя** и убедиться, что оно
   пришло.
6. Юридические тексты `privacy.html`/`consent.html` подтверждены владельцем
   2026-11-29; перед cutover проверить, что они описывают передачу через MAX,
   а не `send.php`/почту.
7. Только после успешного smoke удалить `server/legacy/send.php`,
   `mail-settings.php`, корневой `.htaccess`, `ИНСТРУКЦИЯ_REG_RU.txt`.
   Apache больше не раздаёт статику.

До cutover заявки на текущем Apache-хостинге не принимаются.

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

Образ `uyut-app:smoke` собран из текущего дерева; `docker compose up -d` —
`app` healthy, наружу только nginx `:80`. Проверено: `/` и `/api/health` →
`200` (`maxConfigured: true`); исходники и `assets/data` в образ не попали;
`/docs`, `/tools`, `.env`, `send.php`, `mail-settings.php`, исходники → `404`;
API — `400/403/405/413/415/422` JSON; остановленный `app` → `503` JSON.
`max:check` с реальным токеном: бот и канал доступны, `is_admin: true`.
