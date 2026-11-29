# Сайт мастерской «УЮТ»

Статический лендинг мастерской творчества «УЮТ» (Энгельс, ул. Маяковского, 47а):
`index.html` + юридические страницы, изображения в `assets/`, конфиг Apache
`.htaccess`. Серверная часть — в `server/`: Node.js отдаёт статику, принимает
заявки на `POST /api/feedback` и отправляет события в MAX (B1–B7 готовы).
Legacy PHP-шлюз `server/legacy/send.php` / `mail-settings.php` остаётся до
cutover (B9).

Каталоги `server/`, `docs/` и `tools/` закрыты от веба через собственные
`.htaccess` (`Require all denied`). На хостинг `docs/` и `tools/` можно не
загружать.

## Документация

- **[План доработки форм](forms-plan.md)** — регламент, контракт §0, статусы
  задач, порядок работ, DoD и риски. Описание каждой задачи — отдельный файл
  в [`docs/forms-plan-tasks/`](forms-plan-tasks/) (`F1.md` … `B9.md`).
  Одна сессия — один пункт: читать план и только файл своей задачи.
- `tools/tests/README.md` — регресс-тесты, скриншоты и CSS-матрица.
- `tools/README.md` — сборка изображений и каталога, включая фильтр.

## Что уже сделано

- **Изображения.** Адаптивные AVIF/WebP: загружаемый вес главной снижен
  с ~21.9 МБ до ~1.2 МБ. Исходники хранятся во внешнем архиве и в `assets/`
  не входят; в репозитории — только собранные варианты (см. `tools/README.md`).
- **Каталог.** Карточки статически лежат в `index.html`; источник истины —
  `assets/data/workshops.json`, генератор — `tools/build-catalog.py`.
  `catalog.js` — автогенерат, руками не править.
- **Фильтр каталога.** Кнопки `#workFilters` собираются из `newyear` и
  `categories` карточек: `newyear` → первые теги → остальные теги → «Все».
  По умолчанию выбран «Новогодний»; активное состояние и скрытие карточек делает
  `main.js` по `data-tags`. Пустой результат показывает заглушку, без JS панель
  скрыта и видны все карточки. Если `catalog.js` не загрузился, CTA карточек
  скрываются с пояснением.
- **Диалоги.** Форма и описание мастер-класса — нативные `<dialog>`: Escape,
  ловушка фокуса, инертность фона и возврат фокуса даёт браузер.
- **SEO.** `canonical`, OG/Twitter, JSON-LD `LocalBusiness`, `robots.txt`,
  `sitemap.xml`, favicon и `og:image`. Домен — `https://uyutengels.ru/`.
- **Доступность.** Skip-link, `aria-expanded` у меню, `prefers-reduced-motion`,
  фолбэк `.reveal` без JS, видимый фокус, контраст AA.
- **Новогодний слой.** Включён классом `ny` на `<html>`. Весь декор — `.ny`-правила
  в конце `assets/css/styles.css` и `aria-hidden`-узлы в `index.html`; без класса
  страница выглядит как обычная. Чтобы снять оформление, достаточно убрать `class="ny"`
  и поднять `styles.css?v=`; фильтр и обязательная категория `newyear` при этом
  остаются в данных.

## Правки контента и изображений

```bash
python3 tools/build-adapted-images.py   # новые/заменённые фото -> assets/img/*, images.js
python3 tools/build-catalog.py          # workshops.json -> карточки, фильтр + catalog.js
python3 tools/build-favicon.py          # после замены логотипа
python3 tools/build-og-image.py         # после замены фото входа (og:image)
```

`build-catalog.py` сам вызывает `wire-adapted-images.py`, отдельный запуск не нужен.
Тексты, цены и порядок мастер-классов правятся только в `assets/data/workshops.json`.

После правки `styles.css` / `main.js` / `images.js` поднять `?v=` в `index.html`.
Сейчас: `styles.css` = 20, `main.js` = 21, `images.js` = 7; `catalog.js?v=` генератор
обновляет сам. Без этого годовой `immutable`-кэш держит старые файлы.

## Node-сервер (B1–B7)

`npm ci`, `npm start` — статика и API на `PORT` (по умолчанию 3000, bind
127.0.0.1); `npm test` — тесты сервера (`node:test`, Node 20+). Заявка
валидируется, превращается в текст `feedback.created` и уходит в канал MAX
через очередь 2 msg/s; сбой доставки — `503`, без ложного успеха. Rate limit
20 заявок / 10 мин на IP включён по умолчанию.

Команды MAX (нужен `.env` с токеном и CA Минцифры):

- `npm run max:chat-id` — запускать **до** добавления бота в канал: печатает
  `chat_id` события `bot_added`; ID прописать в `MAX_CHAT_ID`.
- `npm run max:check` — профиль бота + админка канала (`is_admin`, `write`).
- `npm run max:send-test` — тестовое сообщение «Проверка связи УЮТ» в канал.

Секреты и CA:

- Конфигурация — только env, образец в `.env.example`. Секреты
  `MAX_BOT_TOKEN` / `MAX_CHAT_ID` — только `.env` (права 600) или systemd
  `EnvironmentFile`, **в git не коммитить**; в логи целиком не писать.
- `platform-api2.max.ru` подписан CA Минцифры: собрать PEM (root + sub CA с
  gu-st.ru, пути `content/lending/russian_trusted_root_ca_pem.crt` и
  `russian_trusted_sub_ca_pem.crt`) и задать `NODE_EXTRA_CA_CERTS`; отключать
  проверку TLS запрещено. Локально bundle лежит в `certs/russian_trusted.pem`
  (в git не попадает), путь прописан в `.env`; в продакшене —
  `/etc/uyut/certs/russian_trusted.pem` и `Environment=` в systemd (B9).
  Важно: Node читает `NODE_EXTRA_CA_CERTS` при старте, раньше `--env-file`,
  поэтому npm-скрипты с `.env` загружают его через shell (`set -a; . ./.env`),
  а не через `--env-file`. Процедура целиком — в `docs/forms-plan-tasks/B2.md`.

## Деплой (docker-compose, B9)

Инфраструктура: `nginx` (единственный публикуемый порт — 80, позже 443)
принимает все запросы и проксирует в `app` — Node со статикой и API. Порт app
наружу не публикуется. Секреты — `.env` (права 600), CA Минцифры —
`certs/russian_trusted.pem` (монтируется в контейнер, в образ не попадает).
Кэш-заголовки и deny-list статики живут в Node (`server/app.js`), в nginx
не дублируются.

```bash
cp .env.example .env   # заполнить MAX_BOT_TOKEN/MAX_CHAT_ID/SITE_ORIGIN
docker compose up -d --build
curl http://127.0.0.1/api/health
```

MAX-команды внутри контейнера (env уже задан compose'ом, `.env` внутри не нужен):

```bash
docker compose exec app node server/max-cli.js check
docker compose exec app node server/max-cli.js send-test
```

Релиз и rollback — по тегу образа; старый контейнер останавливается до старта
нового, поэтому два отправителя MAX не сосуществуют (лимит 2 msg/s сохранён):

```bash
IMAGE_TAG=<sha> docker compose build app
IMAGE_TAG=<sha> docker compose up -d --no-deps app   # откат: предыдущий sha
```

Локальная проверка формы без TLS: `NODE_ENV=development docker compose up -d app`
(в production-режиме http-страница получит `403` при отправке). Внимание:
валидная заявка уходит в канал из `.env` — для локальных тестов использовать
staging-бот/канал. Локальный Docker-smoke пройден (2026-11-29); staging,
production-cutover (TLS `:443`, переключение с Apache, удаление PHP) и
мониторинг остаются — нужен VPS. Подробности — в `docs/forms-plan-tasks/B9.md`.

## Проверки

До миграции сайт должен быть доступен по HTTP:

```bash
python3 -m http.server 8899 --bind 127.0.0.1
node tools/tests/test-lock.mjs
node tools/tests/test-form.mjs
node tools/tests/test-adapted.mjs
node tools/tests/test-catalog.mjs
node tools/tests/test-nojs.mjs
node tools/tests/test-mobile-menu.mjs
```

После миграции статику и API отдаёт Node: `PORT=8899 npm start`; CDP-тесты
требуют Node 22+. Подробности, скриншоты и CSS-матрица — в
`tools/tests/README.md`.

## Открытые вопросы

- **Заявки и MAX.** Legacy PHP-шлюз перенесён в `server/legacy/` и закрыт
  `.htaccess`, с веба он недоступен, поэтому до миграции заявки не принимаются.
  Целевая схема — Node.js + MAX Bot API, канал руководителя; см.
  `docs/forms-plan.md` (B1–B9). Токен бота, `MAX_CHAT_ID`, приватный канал и
  CA Минцифры проверены локально (`max:check`, 2026-11-29); для cutover
  остались VPS, staging и TLS. Формулировки
  `privacy.html`/`consent.html` подтверждены владельцем (F11, 2026-11-29).
  SMTP/SPF/DKIM/DMARC больше не используются.
- **JSON-LD.** `openingHours`, `geo` и `aggregateRating` не размечены: их значений
  нет в разметке. Выдумывать данные нельзя — нужны ответы владельца.
- **Хостинг.** После заливки проверить `curl -I` для `favicon.ico`, `robots.txt`,
  `sitemap.xml` и `og:image`, а также превью ссылки в Telegram/VK (они кэшируют URL).

## Правила правок

1. Новые стили и скрипты — в `assets/css/styles.css` и `assets/js/main.js`.
   Инлайн допустим только для feature-detect `html.js`, 3-секундного
   `reveal-fallback` и JSON-LD.
2. В CSS — базовые правила, затем по одному блоку `@media` на брейкпоинт
   (1050 → 900 → 700 → 650 → 380 → 360) и `prefers-reduced-motion` последним.
3. Использовать токены `:root`; новые цвета и шрифты не добавлять.
4. Декор — `aria-hidden="true"` и `pointer-events:none`, без новых точек TAB.
5. Неправильная правка каталога затрётся генератором: менять `workshops.json`,
   а не сгенерированные карточки. Порядок кнопок фильтра и дефолт —
   `DEFAULT_FILTER` в `tools/build-catalog.py`.
6. Перед коммитом — регресс-тесты и скриншоты 1920/1280/768/390.
