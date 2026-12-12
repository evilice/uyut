# Сайт мастерской «УЮТ»

Статический лендинг мастерской творчества «УЮТ» (Энгельс, ул. Маяковского,
47а) и Node-сервис, который отдаёт эту статику и принимает заявки.
Домен — `https://uyutengels.ru/`.

- **Frontend:** `apps/web/` — лендинг `index.html`, юридические страницы
  (`privacy.html`, `consent.html`, `user-agreement.html`) и `assets/`.
- **Backend:** `apps/api/` на Node.js 22+: статика, `POST /api/feedback`,
  отправка события в MAX через Bot API.
- **Деплой:** `docker-compose.yml` — nginx как единая точка входа, `app` с
  Node внутри, `worker` для outbox → MAX, `db` — PostgreSQL 16. Порты
  `app`/`worker` наружу не публикуются, БД доступна только на loopback.
- **Legacy:** старый PHP-приёмник удалён; форма работает только через Node/MAX.

Подробности по серверу, контракту формы и MAX — в
[`backend.md`](backend.md). Деплой, MAX-бот, cutover и rollback — в
[`deploy.md`](deploy.md). Технический долг и осознанные компромиссы — в
[`TECH-DEBT.md`](TECH-DEBT.md). SEO-аудит прода и план оптимизации — в
[`seo.md`](seo.md).

## Новый виток: сервис бронирования и AI-помощник

План развития из формы-заявки в сервис бронирования с админ-ботом,
мини-приложением MAX, AI-командами и публичной записью:
[`booking/README.md`](booking/README.md). Там этапы, последовательность
User Stories и правила декомпозиции. Декомпозиция на 144 задачи, общие
технические решения и порядок реализации — в
[`booking/DECOMPOSITION.md`](booking/DECOMPOSITION.md). Первый релиз в прод
принят 2026-12-06; критический путь, чек-лист выката/отката и отложенные
пункты — в [`booking/RELEASE-1.md`](booking/RELEASE-1.md).

## Текущее состояние

- Сайт и форма работают на Node: три режима заявки, валидация, rate limit,
  сохранение в PostgreSQL и доставка события в MAX через outbox worker,
  `GET /api/health`.
- `npm test` — зелёный; локальный Docker-smoke пройден 2026-11-29: снаружи
  доступен только nginx, API отвечает JSON, служебные файлы отдают `404`.
- GitHub Actions (`.github/workflows/ci.yml`) на push в `main` и pull request
  запускает `npm test`, `npm run test:db` на свежем `postgres:16-alpine` с
  отдельной тестовой БД, `npm run test:backup`, `npm run test:restore` и
  `npm run test:alerts` (временный PostgreSQL в Docker).
- TLS-конфигурация проверена 2026-12-01 с временным сертификатом:
  `http → https`, `www → apex`, HTTP/2, ACME-челлендж, API по TLS.
- MAX проверен локально с реальным токеном (`max:check`, 2026-11-29): бот
  видит канал, `is_admin: true`.
- Юридические тексты `apps/web/privacy.html`/`consent.html`/`user-agreement.html`
  обновлены под R1 (US-24/T-01, редакция 2026-12-06): хранение заявок в
  PostgreSQL на VDS в РФ, сроки хранения, права и отзыв согласия. Редакции
  сохранены в `apps/web/consent-2026-11-29.html` и `consent-2026-12-06.html`.
- Реестр версий согласия `consent_versions` (US-24/T-01): append-only,
  активна последняя утверждённая редакция; заявка сохраняет версию, которая
  была активна в момент создания. Версия выбирается сервером, а не формой.
- Retention R1 выкачен на VDS 2026-12-06 (US-24/T-02): `retention_policy` с
  сроками и `retention_state`; джоба `node apps/worker/cli.js retention` по
  умолчанию dry-run, `--apply` обезличивает старые финальные заявки, удаляет
  старый аудит (только с transaction-local cutoff) и истёкшие ключи
  идемпотентности. Advisory lock, пачки, отчёт без ПДн и метрики
  `uyut_retention_*`; cron — ежедневно 04:10 MSK; логи/бэкапы — внешние
  механизмы. Runbook — [`retention-runbook.md`](retention-runbook.md).
- R1 принят 2026-12-06 (журнал — [`booking/RELEASE-1.md`](booking/RELEASE-1.md#11-журнал-выката)).
  Отложенный пункт: `US-24/T-03` (отзыв/удаление) — **не забыть закрыть**,
  до его реализации `owner` обрабатывает обращения вручную
  ([§12](booking/RELEASE-1.md#12-отложено-из-r1-не-забыть-закрыть)).
- Production-cutover на VDS: nginx проксирует в Node; для включения HTTPS
  выполнить `deploy/init-letsencrypt.sh` (Let's Encrypt), продление — cron с
  `deploy/renew-cert.sh`. Перед выдачей DNS должен указывать на VDS:
  `AAAA` — на IPv6 VDS или удалены. Apache/PHP больше не используются.
- Доменный слой заявок готов: `createRequest` сохраняет заявку, историю,
  ключ идемпотентности, аудит и событие outbox одной транзакцией;
  `transitionRequest` меняет статус, пишет историю, аудит и событие
  `request.status_changed` так же атомарно. Публичный `POST /api/feedback`
  переключён на БД (US-02/T-05): заявка сохраняется до ответа клиенту,
  `Idempotency-Key` защищает повторную отправку JS-формы (повтор без JS —
  TD-022), в MAX уходит только outbox через worker. Если `APP_DATABASE_URL`
  не задан, статика и health работают, а приём заявок отвечает `503`.
- Доменные правила записи готовы (US-01/T-03): `time.js` строго разбирает
  моменты с зоной и границы дня, `intervals.js` работает с полуинтервалами
  `[start, end)`, `booking-rules.js` считает сетку 11:00–18:00, буферы,
  вместимость, рабочие часы, блокировки и причины отказа
  (`outside_hours`, `closed`, `past`, `overlap`, `buffer`, `capacity`,
  `resource_busy`, `service_unavailable`). Расчёт не читает БД и системные
  часы: правила, занятость и `now` передаются аргументами.
- Сервис правил записи готов (US-01/T-05): `getBookingRules` отдаёт снимок
  услуг, часов, блокировок и настроек для US-03; команды `updateService`,
  `archiveService`, `setWorkingHours`, `addCalendarBlock`,
  `removeCalendarBlock`, `updateSetting` проверяют роль `owner`, версию
  (`409`), пишут аудит и не переписывают прошлые данные. Диагностика
  «услуга без доступных стартов» читается поверх правил; HTTP-маршруты
  появятся в US-10/US-13.
- Платформа PostgreSQL готова: сервис `db`, пул, миграции, тестовая БД и
  integration-тесты (`npm run db:migrate`, `npm run test:db`). API и worker
  ходят ролью `uyut_app` без владения таблицами и DDL (TD-006 закрыт);
  миграции и бэкапы — владельцем `POSTGRES_USER`.
- Ежедневные бэкапы PostgreSQL готовы (US-23/T-01): `deploy/backup.sh` делает
  `pg_dump` из контейнера `db`, сжимает и шифрует AES-256 ключом с правами
  `600`, проверяет архив через `pg_restore --list`, требует отдельный диск от
  проекта и данных PostgreSQL (иначе запуск падает), хранит 30 дней и пишет
  метаданные и Prometheus-метрику `backup.prom`. Запуск — cron, параллельные запуски
  блокируются. Проверенное восстановление готово (US-23/T-02, кодовая часть):
  `deploy/restore.sh` сверяет sha256 и возраст бэкапа, восстанавливает во
  временную БД, прогоняет smoke без ПДн в отчёте и удаляет временную БД;
  журнал — `restore-history.jsonl`, runbook —
  [`restore-runbook.md`](restore-runbook.md). Cron бэкапа и еженедельного
  restore-test установлены и проверены на VDS: первый плановый бэкап
  2026-12-06 03:17 MSK — ok, 52 832 Б, `backup.prom` обновлён.
- Worker outbox готов (`packages/core/src/services/outbox-worker.js`, процесс
  `apps/worker`): аренда через `SKIP LOCKED`, повторы с backoff, dead-letter,
  ручной повтор и метрики очереди. Доставка в MAX подключена (US-05/T-04):
  worker читает заявку по `requestId`, рендерит текущий формат и отправляет
  через общий клиент. Сбои 429/5xx/timeout/401/403, падение после доставки в
  том же процессе и два worker'а покрыты integration-тестами; дубль после
  рестарта остаётся известным ограничением R1 (TD-020). Retention отправленных
  событий — `pruneSentOutboxEvents` с dry-run по `sent_at` (US-05/T-06,
  политика — US-24/T-02). Для запуска нужны `APP_DATABASE_URL`,
  `MAX_BOT_TOKEN` и `MAX_CHAT_ID`.
- Health/readiness готовы (US-23/T-03): `GET /api/health` — liveness без
  изменений; `GET /api/ready` проверяет БД, миграции, свежесть heartbeat
  worker'а и переполнение/lag outbox (`ok/degraded/failing`, `failing` → 503,
  пустая очередь — норма; снаружи ограничен `limit_req`, TD-033 закрыт).
  Worker пишет heartbeat в `worker_heartbeats` каждые 30 с; отдельный
  health — `node apps/worker/cli.js health` (healthcheck в compose).
  Опечатка в строке подключения падает на старте (TD-023 закрыт). Контракт —
  [`backend.md`](backend.md#readiness-us-23t-03).
- Метрики и алерты готовы (US-23/T-04/T-05): `GET /api/metrics` закрыт
  токеном и nginx (scrape только из внутренней сети); контур алертов —
  `deploy/alerts.sh` по cron на хосте VDS (БД, worker/outbox, MAX 401/403,
  диск, бэкап/восстановление, retention, аудит): MAX через outbox `alert.raised`
  (при мёртвой БД/worker — напрямую), cooldown 6 ч, «✅ Восстановлено»,
  метрики `alerts.prom`. Фактическая конфигурация R1 — только MAX
  (Telegram поддержан, но не подключён; риск TD-037). Runbook —
  [`alerts-runbook.md`](alerts-runbook.md), журнал инцидентов —
  [`incidents.md`](incidents.md). На VDS выкачено и проверено: cron каждые
  5 минут, тестовый алерт доставлен в рабочую группу MAX.

## Структура репозитория

| Путь | Назначение |
|---|---|
| `apps/web/index.html` | Лендинг: каталог, карточки, диалоги, форма заявки |
| `apps/web/privacy.html`, `apps/web/consent.html`, `apps/web/user-agreement.html` | Юридические страницы |
| `apps/web/consent-<version>.html` | Неизменяемые копии редакций согласия для реестра `consent_versions` |
| `apps/web/assets/css/styles.css`, `apps/web/assets/js/main.js` | Стили и поведение страницы |
| `apps/web/assets/js/catalog.js`, `images.js` | Автогенераты, руками не править |
| `content/workshops.json` | Источник текстов, цен и тегов каталога |
| `apps/web/assets/img/` | Собранные AVIF/WebP-варианты, JPEG для `og:image` |
| `apps/api/` | Node-сервер и тесты (`apps/api/test/`) |
| `apps/admin/`, `apps/worker/` | Мини-приложение (позже) и процесс worker'а outbox |
| `packages/` | Домен и PostgreSQL (`packages/core`), клиент и доставка MAX (`packages/max`), миграции |
| `deploy/` | nginx-конфиг, TLS (Let's Encrypt), бэкап/восстановление, retention, контур алертов |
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
  дополнительно требует 10–15 цифр; сервер проверяет то же правило и
  отклоняет посторонние символы.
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
- **Отправка.** `POST` на `action` формы (`/api/feedback`) с JSON и
  `Idempotency-Key` в заголовке: повтор после сбоя переиспользует ключ, после
  успеха он сбрасывается. Таймаут клиента — 25 с (больше серверного бюджета
  MAX). На время запроса форма получает `aria-busy`, кнопка блокируется.
  После успеха показывается экран «Заявка отправлена». Без JS ключ генерирует
  сервер.
- **Ошибки.** Показывается `message` сервера как текст (`textContent`), поле из
  `field` получает фокус и `aria-invalid`. Для таймаута и сети — свои тексты с
  телефоном мастерской. Ввод в поле скрывает ошибку.

### SEO и доступность

`canonical`, OG/Twitter, JSON-LD `LocalBusiness`, `robots.txt`, `sitemap.xml`,
favicon и `og:image` настроены. Есть skip-link, `aria-expanded` у меню,
`prefers-reduced-motion`, фолбэк `.reveal` без JS, видимый фокус и контраст AA.

JSON-LD не содержит `openingHours`, `geo` и `aggregateRating`: значений нет в
разметке, выдумывать данные нельзя. Нужны ответы владельца.

Аудит прода 2026-12-02 и план улучшений P0–P2 (архитектура лендингов,
аналитика, title/H1, микроразметка, Яндекс.Бизнес и гигиена) — в
[`seo.md`](seo.md).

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
`main.js` = 23, `images.js` = 7. `catalog.js?v=` генератор обновляет сам.

## Запуск и проверки

```bash
npm ci
npm start          # http://127.0.0.1:3000
npm run start:local # то же, но с переменными из .env (MAX)
npm run dev        # перезапуск при изменении, читает .env
npm test           # node:test, серверные тесты (БД не нужны)
TEST_DATABASE_URL=postgres://uyut:change-me@127.0.0.1:5432/uyut_test npm run test:db
# test:db дополнительно проверяет HTTP → createRequest → PostgreSQL → outbox
```

Оба прогона выполняет CI (`.github/workflows/ci.yml`) на push в `main` и pull
request: `postgres:16-alpine`, отдельная БД `uyut_test`, `TZ=UTC`.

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
требуют Node 22+ и Chromium; сервер — Node 22+. Скриншоты, CSS-матрица и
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

## Технический долг и завершение задачи

После выполнения задачи **всегда запускается независимое ревью**: отдельный
агент или чистый контекст проверяет дифф, карточку задачи и тесты, не
опираясь на пояснения автора. Ревью фиксирует замечания по severity и
проверяет, что обязательные тесты действительно покрывают изменения.

После выполнения задачи, включая ревью, исполнитель (человек или AI-агент)
обязан разделить найденные замечания на две группы и показать этот список в
итоговом ответе.

1. **Исправить сейчас** — блокеры, безопасность и приватность, риск потери
   данных, нарушение контрактов или инвариантов, регрессии и обязательные
   тесты. Такие пункты чинятся до закрытия задачи.
2. **Технический долг** — осознанные компромиссы, отложенные улучшения и
   работы, зависящие от будущих историй. Они записываются в
   [`TECH-DEBT.md`](TECH-DEBT.md) отдельной записью с ID, приоритетом,
   источником, риском, планом и триггером. Оставлять их только в чате, PR или
   комментарии нельзя.

Правила:

- запись создаётся в той же задаче, где найден риск;
- запланированные продуктовые задачи из `RELEASE-1.md`/`DECOMPOSITION.md` —
  не техдолг;
- если долг становится блокером, он чинится в текущей задаче, а запись
  закрывается;
- закрытые записи не удаляются: меняется статус и добавляется ссылка на
  исправление;
- формат записи и текущий список — в [`TECH-DEBT.md`](TECH-DEBT.md).

## Проверка после заливки

Проверить `curl -I` для `favicon.ico`, `robots.txt`, `sitemap.xml` и
`og:image`, а также превью ссылки в Telegram/VK: они кэшируют URL. После
смены фото входа дать `og:image` новое имя.
