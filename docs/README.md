# Сайт мастерской «УЮТ»

Статический лендинг мастерской творчества «УЮТ» (Энгельс, ул. Маяковского,
47а) и Node-сервис, который отдаёт эту статику и принимает заявки.
Домен — `https://uyutengels.ru/`.

- **Frontend:** `apps/web/` — лендинг `index.html`, юридические страницы
  (`privacy.html`, `consent.html`, `user-agreement.html`) и `assets/`.
- **Backend:** `apps/api/` на Node.js 20+: статика, `POST /api/feedback`,
  отправка события в MAX через Bot API.
- **Деплой:** `docker-compose.yml` — nginx как единая точка входа, `app` с
  Node внутри. Порт `app` наружу не публикуется.
- **Legacy:** старый PHP-приёмник удалён; форма работает только через Node/MAX.

Подробности по серверу, контракту формы и MAX — в
[`backend.md`](backend.md). Деплой, MAX-бот, cutover и rollback — в
[`deploy.md`](deploy.md).

## Текущее состояние

- Сайт и форма работают на Node: три режима заявки, валидация, rate limit,
  отправка в MAX, `GET /api/health`.
- `npm test` — зелёный; локальный Docker-smoke пройден 2026-11-29: снаружи
  доступен только nginx, API отвечает JSON, служебные файлы отдают `404`.
- TLS-конфигурация проверена 2026-12-01 с временным сертификатом:
  `http → https`, `www → apex`, HTTP/2, ACME-челлендж, API по TLS.
- MAX проверен локально с реальным токеном (`max:check`, 2026-11-29): бот
  видит канал, `is_admin: true`.
- Юридические тексты `apps/web/privacy.html`/`apps/web/consent.html` подтверждены владельцем
  2026-11-29 и описывают передачу заявки через приватный канал MAX.
- Production-cutover на VDS: nginx проксирует в Node; для включения HTTPS
  выполнить `deploy/init-letsencrypt.sh` (Let's Encrypt), продление — cron с
  `deploy/renew-cert.sh`. Перед выдачей DNS должен указывать на VDS:
  `AAAA` — на IPv6 VDS или удалены. Apache/PHP больше не используются.
- Заявки в БД не хранятся. Очередь MAX живёт в памяти процесса: при рестарте
  ожидающие события теряются. Автоматического retry нет — пользователь видит
  `503` и может повторить сам.

## Структура репозитория

| Путь | Назначение |
|---|---|
| `apps/web/index.html` | Лендинг: каталог, карточки, диалоги, форма заявки |
| `apps/web/privacy.html`, `apps/web/consent.html`, `apps/web/user-agreement.html` | Юридические страницы |
| `apps/web/assets/css/styles.css`, `apps/web/assets/js/main.js` | Стили и поведение страницы |
| `apps/web/assets/js/catalog.js`, `images.js` | Автогенераты, руками не править |
| `content/workshops.json` | Источник текстов, цен и тегов каталога |
| `apps/web/assets/img/` | Собранные AVIF/WebP-варианты, JPEG для `og:image` |
| `apps/api/` | Node-сервер и тесты (`apps/api/test/`) |
| `apps/admin/`, `apps/worker/` | Появятся с мини-приложением и фоновыми задачами |
| `packages/` | Общие контракты и домен, когда появится общий код |
| `deploy/` | nginx-конфиг, выдача и продление TLS (Let's Encrypt) |
| `tools/` | Генераторы изображений, каталога, фавиконов и регресс-тесты |
| `docs/` | Документация; закрыта от веба |
| `certs/`, `.env` | Локальные секреты и CA; в git не попадают |

Публичный корень — `apps/web`. `docs/`, `tools/`, `apps/`, `content/`,
`deploy/` лежат вне его. Дополнительно deny-list в `apps/api/app.js`
закрывает служебные пути, `node_modules/`, `.env`, `.git`, PHP-исходники
и резервные файлы.

## Frontend

### Каталог и фильтр

Карточки мастер-классов статически лежат в `apps/web/index.html`. Источник истины —
`content/workshops.json`; генератор — `tools/build-catalog.py`.
`apps/web/assets/js/catalog.js` — автогенерат, ручная правка затрётся.

Фильтр `#workFilters` собирается из `newyear` и объединения `categories`
карточек. Порядок кнопок: `newyear` → первые теги карточек → остальные теги →
«Все». По умолчанию выбран «Новогодний» (`DEFAULT_FILTER` в генераторе).
Активное состояние и скрытие карточек делает `main.js` по `data-tags`.

- Пустой результат показывает заглушку `#workEmpty`.
- Без JS панель фильтра скрыта, видны все карточки.
- Если `catalog.js` не загрузился, CTA карточек скрываются и показывается
  пояснение.
- `all` зарезервирован и не может быть категорией в JSON.

### Диалоги

Форма заявки и описание мастер-класса — нативные `<dialog>`. Escape, ловушка
фокуса, инертность фона и возврат фокуса даёт браузер. Переход
«описание → запись» открывает форму поверх закрытого описания; блокировка
прокрутки пересчитывается по факту открытого диалога.

### Форма заявки

Три режима: `booking` (запись), `event` (мероприятие), `certificate`
(подарочный сертификат). Переключение — через `openForm(type, workshop)`.
Активный `fieldset` включён, остальные получают `disabled` и `hidden`, поэтому
чужие поля не попадают в `FormData` и payload.

Общие поля: `name`, `contact`, `phone` или `email`, `comment`,
`personalDataConsent`; скрытые `formType` и `_honey`. Поля режимов — в
[`backend.md`](backend.md#контракт-заявки).

Поведение:

- **Способ связи.** `contact` — `Телефон` (по умолчанию), `Telegram`, `MAX`,
  `E-mail`. При `E-mail` показывается и включается почта, телефон скрывается и
  выключается; в остальных случаях — наоборот. В заявку попадает ровно один
  контакт.
- **Телефон.** Строгая RU-маска `+7(XXX)XXX-XX-XX` при вводе; при фокусе на
  пустое поле подставляется `+7(`. Иностранный номер ввести нельзя. Клиент
  дополнительно требует 10–15 цифр; сервер проверяет то же правило.
- **Дата и время записи.** Нативный календарь и селект из 16 слотов
  11:00–18:30 с шагом 30 минут. Минимальная дата — сегодня в
  `Europe/Saratov`. Неполная пара и прошедший слот блокируются с русскими
  сообщениями; прошедшее «сегодня + слот» тоже.
- **Количество участников.** `people` по умолчанию `1`, обязательное, 1–50.
  У `guests` и `sum` значений по умолчанию нет.
- **Формат мероприятия.** Обязательный пустой первый пункт; пять допустимых
  форматов перечислены в `backend.md`.
- **Черновик.** При обычном закрытии формы введённые общие поля сохраняются.
  Полный сброс — только после успешной отправки; тогда `contact` снова
  `Телефон`, `people` снова `1`.
- **Отправка.** `POST` на `action` формы (`/api/feedback`) с JSON. Таймаут
  клиента — 25 с (больше серверного бюджета MAX). На время запроса форма
  получает `aria-busy`, кнопка блокируется. После успеха показывается экран
  «Заявка отправлена».
- **Ошибки.** Показывается `message` сервера как текст (`textContent`), поле из
  `field` получает фокус и `aria-invalid`. Для таймаута и сети — свои тексты с
  телефоном мастерской. Ввод в поле скрывает ошибку.

### SEO и доступность

`canonical`, OG/Twitter, JSON-LD `LocalBusiness`, `robots.txt`, `sitemap.xml`,
favicon и `og:image` настроены. Есть skip-link, `aria-expanded` у меню,
`prefers-reduced-motion`, фолбэк `.reveal` без JS, видимый фокус и контраст AA.

JSON-LD не содержит `openingHours`, `geo` и `aggregateRating`: значений нет в
разметке, выдумывать данные нельзя. Нужны ответы владельца.

### Новогодний слой

Включён классом `ny` на `<html>`. Весь декор — `.ny`-правила в конце
`apps/web/assets/css/styles.css` и `aria-hidden`-узлы в `apps/web/index.html`. Без класса
страница выглядит как обычная. Чтобы снять оформление, достаточно убрать
`class="ny"` и поднять `styles.css?v=`; фильтр и обязательная категория
`newyear` при этом остаются в данных.

## Контент и изображения

```bash
python3 tools/build-adapted-images.py   # новые/заменённые фото -> apps/web/assets/img/*, images.js
python3 tools/build-catalog.py          # workshops.json -> карточки, фильтр + catalog.js
python3 tools/build-favicon.py          # после замены логотипа
python3 tools/build-og-image.py         # после замены фото входа (og:image)
```

`build-catalog.py` сам вызывает `wire-adapted-images.py`, отдельный запуск не
нужен. Тексты, цены, порядок и теги мастер-классов правятся только в
`content/workshops.json`. Исходные фото в репозитории не хранятся — они
лежат во внешнем архиве; подробности и особые случаи — в
[`tools/README.md`](../tools/README.md).

Адаптивные AVIF/WebP снизили загружаемый вес главной страницы с ~21.9 МБ до
~1.2 МБ. В репозитории лежат только собранные варианты и автогенераты.

После правки `styles.css` / `main.js` / `images.js` нужно поднять `?v=` в
`apps/web/index.html`: на них годовой `immutable`-кэш. Сейчас: `styles.css` = 21,
`main.js` = 22, `images.js` = 7. `catalog.js?v=` генератор обновляет сам.

## Запуск и проверки

```bash
npm ci
npm start          # http://127.0.0.1:3000
npm run start:local # то же, но с переменными из .env (MAX)
npm run dev        # перезапуск при изменении, читает .env
npm test           # node:test, серверные тесты
```

Секреты и MAX-команды требуют `.env` (образец — `.env.example`). Подробности —
в [`backend.md`](backend.md#конфигурация).

Регресс-тесты страницы запускаются против локального HTTP-сервера:

```bash
python3 -m http.server 8899 --bind 127.0.0.1
node tools/tests/test-lock.mjs
node tools/tests/test-form.mjs
node tools/tests/test-adapted.mjs
node tools/tests/test-catalog.mjs
node tools/tests/test-nojs.mjs
node tools/tests/test-mobile-menu.mjs
```

Для проверки через Node (статика и API): `PORT=8899 npm start`. CDP-тесты
требуют Node 22+ и Chromium; сервер — Node 20+. Скриншоты, CSS-матрица и
переменные окружения описаны в
[`tools/tests/README.md`](../tools/tests/README.md).

## Правила правок

1. Новые стили и скрипты — в `apps/web/assets/css/styles.css` и `apps/web/assets/js/main.js`.
   Инлайн допустим только для feature-detect `html.js`, 3-секундного
   `reveal-fallback` и JSON-LD.
2. В CSS — базовые правила, затем по одному блоку `@media` на брейкпоинт
   (1050 → 900 → 700 → 650 → 380 → 360) и `prefers-reduced-motion` последним.
3. Использовать токены `:root`; новые цвета и шрифты не добавлять.
4. Декор — `aria-hidden="true"` и `pointer-events:none`, без новых точек TAB.
5. Неправильная правка каталога затрётся генератором: менять
   `workshops.json`, а не сгенерированные карточки. Порядок кнопок фильтра и
   дефолт — `DEFAULT_FILTER` в `tools/build-catalog.py`.
6. После правки `styles.css` / `main.js` / `images.js` поднять `?v=` в
   `apps/web/index.html`; иначе годовой `immutable`-кэш держит старые файлы.
7. Перед коммитом — `npm test`, регресс-тесты и скриншоты
   1920/1280/768/390.

## Проверка после заливки

Проверить `curl -I` для `favicon.ico`, `robots.txt`, `sitemap.xml` и
`og:image`, а также превью ссылки в Telegram/VK: они кэшируют URL. После
смены фото входа дать `og:image` новое имя.
