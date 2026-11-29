# Регресс-проверки (пункт 5)

Скрипты запускаются локально, без npm-зависимостей (Node 22+, Chromium).
Сайт должен быть доступен по HTTP — `tools/tests` закрыт от веба через `tools/.htaccess`.

```bash
# в корне проекта
python3 -m http.server 8899 --bind 127.0.0.1
# или Node-сервер: статика + POST /api/feedback (B1–B8)
PORT=8899 npm start
```

Дальше — в отдельном терминале:

```bash
node tools/tests/test-lock.mjs          # диалоги, lock, Escape, лайтбокс
node tools/tests/test-form.mjs          # контракт payload/запроса, режимы, ответы, ошибка/фокус, timeout, сброс
node tools/tests/test-adapted.mjs       # картинки, CLS, модалки, лайтбокс
node tools/tests/test-catalog.mjs       # статический каталог, data-i, шаги в модалке
CASE=blocked node tools/tests/test-catalog.mjs   # catalog.js заблокирован
node tools/tests/test-nojs.mjs          # JS полностью отключён
node tools/tests/test-mobile-menu.mjs   # мобильное меню: sticky-шапка и видимость при прокрутке
```

## Временный мок API

Пока Node-сервер не готов (B1–B3), форму можно проверить через dev-мок:
он отдаёт статику и `POST /api/feedback`, в веб не попадает (`tools/` закрыт).
Удалить после подключения реального API.

```bash
PORT=8898 python3 tools/mock-feedback.py
```

Режим ответа задаётся query-параметром `action` формы (через консоль браузера):

```js
document.getElementById('modalForm').action = '/api/feedback?mock=422';
// mock=429 | 503 | timeout; без параметра — успех
```

Запросы проверяются с `CDP_URL=http://127.0.0.1:8898/index.html`.

## Матрица стилей (пункт 7)

Сравнение CSS «до/после» по вычисленным стилям всех элементов на 41 ширине —
ловит изменения каскада, которые не проявятся на четырёх скриншотах:

```bash
node tools/tests/css-matrix.mjs save /tmp/css-before.json
# ...правка styles.css...
node tools/tests/css-matrix.mjs save /tmp/css-after.json
node tools/tests/css-matrix.mjs compare /tmp/css-before.json /tmp/css-after.json
```

Два прогона одной версии обязаны дать 0 расхождений, иначе шум (шрифты, ленивые
картинки) — тогда сравнение ничего не доказывает. Ширины включают ±1px вокруг всех
брейкпоинтов (360/380/650/700/900/1050) и канонические 320/360/390/414/768/1024/1280/1440/1920.

`CDP_URL` переопределяет адрес (по умолчанию `http://127.0.0.1:8899/index.html`),
`CHROME` — путь к Chromium (по умолчанию `/snap/bin/chromium`).

## Скриншоты «до/после»

Один процесс = одна ширина (полная страница, анимации выключены, `.reveal` видим,
картинки принудительно `eager`):

```bash
SHOT_OUT=/tmp/uyut-shots SHOT_TAG=before \
  node tools/tests/screenshots.mjs
```

Ширины: `SHOT_W=1920`, `1280`, `768`, `390`. `SHOT_OUT` и `SHOT_TAG` задают каталог
и префикс файла `before-1920.png`. `760` — историческая ширина старых замеров;
для новых проверок используйте `768`.

Сравнение:

```bash
python3 tools/tests/diff_screenshots.py before-1920.png after-1920.png
```

Контрольная пара одной версии обязана дать `0 пикселей` — иначе шум загрузки, а не
регрессия.

## Скриншоты формы (F10)

Карточка формы по режимам `booking` / `event` / `certificate`. Внутренний скролл
`.form-fields` и ограничение высоты диалога раскрыты **только для снимка**,
поэтому в кадре все поля режима; в продакшене скролл остаётся. Один процесс =
одна ширина; снимок — `captureBeyondViewport: true` с clip по абсолютному rect
карточки (вариант F10.4 зафиксирован в коде).

```bash
SHOT_OUT=/tmp/uyut-shots SHOT_TAG=after SHOT_W=390 \
  node tools/tests/screenshots-form.mjs
```

Файлы: `form-<TAG>-<mode>-<W>.png`; ширины 1920/1280/768/390, `SHOT_H` по
умолчанию 900. Скрипт печатает rect карточки и `overflowX` (на 390 обязан быть
0). Сравнение «до/после» — `diff_screenshots.py`, как для полных страниц.

Baseline можно снять из любого коммита, не трогая рабочее дерево:

```bash
git worktree add --detach /tmp/uyut-baseline 5bcb98e
(cd /tmp/uyut-baseline && python3 -m http.server 8899 --bind 127.0.0.1)
CDP_URL=http://127.0.0.1:8899/index.html SHOT_OUT=/tmp/uyut-shots SHOT_TAG=before \
  node tools/tests/screenshots.mjs
git worktree remove /tmp/uyut-baseline
```
