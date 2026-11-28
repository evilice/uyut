# Сайт мастерской «УЮТ»

Статический лендинг мастерской творчества «УЮТ» (Энгельс, ул. Маяковского, 47а):
`index.html` + юридические страницы, PHP-шлюз заявок `send.php` / `mail-settings.php`,
конфиг Apache `.htaccess`, изображения в `assets/`. Хостинг REG.RU (Linux + PHP),
деплой — загрузка содержимого корня через файловую панель, без сборки и CI.

Каталоги `docs/` и `tools/` закрыты от веба через собственные `.htaccess`
(`Require all denied`). На хостинг их можно не загружать.

## Что уже сделано

- **Изображения.** Адаптивные AVIF/WebP: загружаемый вес главной снижен
  с ~21.9 МБ до ~1.2 МБ. Исходники в `assets/` — единственные полные копии, не удалять.
- **Каталог.** 21 карточка статически лежит в `index.html`; источник истины —
  `assets/data/workshops.json`, генератор — `tools/build-catalog.py`.
  `catalog.js` — автогенерат, руками не править.
- **Диалоги.** Форма и описание мастер-класса — нативные `<dialog>`: Escape,
  ловушка фокуса, инертность фона и возврат фокуса даёт браузер.
- **SEO.** `canonical`, OG/Twitter, JSON-LD `LocalBusiness`, `robots.txt`,
  `sitemap.xml`, favicon и `og:image`. Домен — `https://uyutengels.ru/`.
- **Доступность.** Skip-link, `aria-expanded` у меню, `prefers-reduced-motion`,
  фолбэк `.reveal` без JS, видимый фокус, контраст AA.
- **Новогодний слой.** Включён классом `ny` на `<html>`. Весь декор — `.ny`-правила
  в конце `assets/css/styles.css` и `aria-hidden`-узлы в `index.html`; без класса
  страница выглядит как обычная. Чтобы снять оформление, достаточно убрать `class="ny"`
  и поднять `styles.css?v=`.

## Правки контента и изображений

```bash
python3 tools/build-adapted-images.py   # новые/заменённые фото -> assets/img/*, images.js
python3 tools/build-catalog.py          # workshops.json -> карточки + catalog.js
python3 tools/build-favicon.py          # после замены логотипа
python3 tools/build-og-image.py         # после замены фото входа (og:image)
```

`build-catalog.py` сам вызывает `wire-adapted-images.py`, отдельный запуск не нужен.
Тексты, цены и порядок мастер-классов правятся только в `assets/data/workshops.json`.

После правки `styles.css` / `main.js` / `images.js` поднять `?v=` в `index.html`.
Сейчас: `styles.css` = 14, `main.js` = 7, `images.js` = 1; `catalog.js?v=` генератор
обновляет сам. Без этого годовой `immutable`-кэш держит старые файлы.

## Проверки

Сайт должен быть доступен по HTTP:

```bash
python3 -m http.server 8899 --bind 127.0.0.1
node tools/tests/test-lock.mjs
node tools/tests/test-form.mjs
node tools/tests/test-adapted.mjs
node tools/tests/test-catalog.mjs
node tools/tests/test-nojs.mjs
node tools/tests/test-mobile-menu.mjs
```

Подробности, скриншоты и CSS-матрица — в `tools/tests/README.md`.

## Открытые вопросы

- **Заявки не отправляются.** `mail-settings.php` содержит заглушку
  `site@ВАШ-ДОМЕН.ru`, `send.php` отвечает `503` до попытки отправки. Решение
  владельца — убрать PHP и сделать отправку на Node.js; получатель
  `keeetyyys@gmail.com`. После появления эндпоинта проверить реальную доставку
  и настроить SPF/DKIM/DMARC, а не только код ответа.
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
   а не сгенерированные карточки.
6. Перед коммитом — регресс-тесты и скриншоты 1920/1280/768/390.
