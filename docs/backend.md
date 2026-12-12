# Сервер, API и MAX

Node.js 22+ обслуживает статику и API в одном процессе. Заявка проходит путь
`POST /api/feedback` → валидация → PostgreSQL (заявка, аудит и outbox одной
транзакцией) → worker → MAX Bot API. В продакшене перед Node стоит nginx
(см. [`deploy.md`](deploy.md)).

## Файлы сервера

| Файл | Ответственность |
|---|---|
| `apps/api/index.js` | Bootstrap: конфиг, пул PostgreSQL, HTTP-сервер, сигналы |
| `apps/api/app.js` | Маршруты, статика, заголовки, Origin, тело, rate limit, приём заявки |
| `apps/api/config.js` | Чтение и валидация env на старте |
| `apps/api/validate.js` | HTTP-адаптер контракта: старые `422` и нормализованное значение |
| `apps/api/max-cli.js` | `max:check`, `max:chat-id`, `max:send-test` |
| `packages/max/src/client.js` | Клиент MAX Bot API, очередь 2 msg/s и ошибки |
| `packages/max/src/config.js` | MAX-часть env, общая для API и worker |
| `packages/max/src/message.js` | Текст заявки, смены статуса и алерта для MAX |
| `packages/max/src/delivery.js` | Outbox-событие → чтение заявки → MAX |
| `packages/core/src/domain/time.js` | `Europe/Saratov`, `zonedDateTimeToUtc`, даты |
| `packages/core/src/domain/availability.js` | `getStartCandidates`: сетка стартов и причины отказа (US-03/T-01) |
| `apps/api/test/*.test.js` | `node:test`, без реального MAX и без `.env` |
| `apps/api/test/integration/*.test.js` | HTTP → PostgreSQL → outbox, только `test:db` |

ESM, без сборки фронтенда. Зависимости — `sirv` (статика) и `pg`
(PostgreSQL); MAX Bot API вызывается встроенным `fetch` только из worker и
CLI. HTTP-слой заявок в MAX не ходит.

## PostgreSQL и миграции

Платформа БД — в `packages/core`; `apps/api` и `apps/worker` используют её,
но не содержат SQL и бизнес-правил. MAX-клиент, рендер и доставка — в
`packages/max`; `packages/core` про MAX не знает.

| Файл | Ответственность |
|---|---|
| `packages/core/src/db/pool.js` | Пул `pg`, `query`, `withTransaction`, закрытие пула |
| `packages/core/src/db/errors.js` | `DatabaseError`, `DatabaseUnavailableError`, коды |
| `packages/core/src/db/migrate.js` | Runner миграций, `schema_migrations`, advisory lock, checksum |
| `packages/core/src/db/app-url.js` | Проверка `APP_DATABASE_URL`: роль `uyut_app` и все `user`-параметры (TD-006) |
| `packages/core/src/db/roles.js` | Роль приложения `uyut_app`: пароль, права, идемпотентный провижининг (TD-006) |
| `packages/core/src/db/reset.js` | Пересоздание схемы `public` для dev/test |
| `packages/core/src/db/seed.js` | SQL сида каталога услуг |
| `packages/core/src/db/rules.js` | SQL правил: услуги, часы, блокировки, настройки (`seed.version`), advisory lock ключа |
| `packages/core/src/services/rules.js` | Снимок правил, команды владельца, версия и аудит |
| `packages/core/src/services/request-search.js` | Поиск заявок и метрики очереди (US-02/T-06); HTTP-маршруты — US-11/US-13 |
| `packages/core/src/db/cli.js` | `npm run db:migrate`, `db:reset`, `db:seed`, `db:whoami` |
| `packages/core/migrations/` | Нумерованные SQL-миграции, только вперёд |
| `packages/core/test/` | Integration-тесты и helper тестовой БД |

Конфигурация:

- `DATABASE_URL` — рабочая БД **владельцем схемы**: ей ходят миграции
  (`db:migrate`) и тесты. `TEST_DATABASE_URL` — отдельная тестовая БД.
- `APP_DATABASE_URL` — рабочая БД **ролью приложения `uyut_app`**: её
  используют API и worker. `POSTGRES_APP_PASSWORD` — пароль этой роли
  (URL-безопасный, как и `POSTGRES_PASSWORD`). Пароли и имя БД задаются
  `POSTGRES_*` в `.env`, образец — `.env.example`.
- Локально БД поднимается сервисом `db` (`postgres:16-alpine`); порт
  публикуется только на `127.0.0.1`. Тестовая БД создаётся init-скриптом
  `deploy/postgres/init/01-test-db.sh` при первом создании тома.
- Пул ленивый: приложение стартует без доступной БД. Запрос, которому нужна
  БД, получает `DatabaseUnavailableError` с кодом `DB_UNAVAILABLE`; HTTP-слой
  переводит его в `503`, процесс не падает. `POST /api/feedback` сохраняет
  заявку до ответа клиенту, поэтому недоступная БД — `503`, а не потеря
  заявки. Отдельный readiness с проверкой БД — US-23/T-03.
- Без `APP_DATABASE_URL` (и без `DATABASE_URL`) стартует только статика и
  `/api/health`, а приём заявок отвечает `503` «Отправка заявок пока не
  настроена». В production compose всегда передаёт `APP_DATABASE_URL` и
  `DATABASE_URL`, обе — ролью `uyut_app`; без `APP_DATABASE_URL` при
  настроенной БД процесс падает на старте (TD-006).

### Роль приложения (TD-006)

Миграции и бэкапы выполняются под `POSTGRES_USER` — владельцем схемы. API и
worker ходят отдельной ролью `uyut_app`:

- только DML на данные и последовательности; нет владения таблицами, `CREATE`
  на схему `public`, `TRUNCATE`, `REFERENCES` и `TRIGGER`;
- `audit_events`: `SELECT`/`INSERT`/`DELETE` (удаление — только retention-
  триггером по утверждённому сроку), без `UPDATE`;
- `requests` без `DELETE`, `request_status_history` без `UPDATE`/`DELETE`;
  `worker_heartbeats`/`retention_state` без `DELETE`;
- `retention_policy`, `consent_versions`, `schema_migrations` — только чтение;
  `settings_versions` — вставка через триггер без `UPDATE`/`DELETE`;
- роль не является участником роли-владельца, поэтому `SET ROLE` не возвращает
  DDL;
- триггерные функции аудита/истории настроек/услуг читают `public.*` и
  исполняются с `search_path = pg_catalog`: временная таблица `pg_temp` не
  подменяет политику retention или историю.

Миграция `0011_app_role.sql` создаёт роль и раздаёт права; `0012` закрывает
подмену через `search_path`. Пароль задаёт `db:migrate` из
`POSTGRES_APP_PASSWORD`; повторный запуск идемпотентен. На время миграции не
включайте `log_statement=all`: PostgreSQL запишет текст
`ALTER ROLE ... PASSWORD` в серверный лог. После восстановления бэкапа
(`pg_restore --no-owner --no-acl`) обязательно выполнить `db:migrate`: он не
применит уже накатанные миграции, но создаст роль и повторно раздаст права.

Проверка на сервере:

```bash
docker compose exec app node packages/core/src/db/cli.js whoami
# {"user":"uyut_app","superuser":"off"}
docker compose exec app sh -c 'test -z "${POSTGRES_PASSWORD:-}" && echo owner-credentials-absent'
```

Миграции:

- Файл называется `NNN_name.sql`; версия — ведущие цифры. Дубликаты версий и
  имена вне формата отклоняются.
- Runner создаёт `schema_migrations` (`version`, `name`, `checksum`,
  `applied_at`), берёт `pg_advisory_lock` на весь прогон и применяет каждую
  миграцию в отдельной транзакции вместе с записью о ней.
- Ожидание advisory lock ограничено 30 с (параметр `lockTimeoutMs`): занятая
  блокировка даёт понятную ошибку, а не бесконечное зависание деплоя.
- Изменение или удаление применённого файла — ошибка: checksum фиксируется.
  Откат — только новой миграцией, не правкой прошлой.
- `0001_init.sql` — точка отсчёта; прикладные таблицы начинаются со следующей
  миграции.

Команды:

```bash
docker compose up -d --wait db       # локальная БД (в .env заданы POSTGRES_PASSWORD и POSTGRES_APP_PASSWORD)
npm run db:migrate            # миграции + роль uyut_app; повторный запуск безопасен
npm run db:seed               # каталог услуг из content/workshops.json; идемпотентен
npm run db:whoami             # кем подключено приложение: user/superuser
ALLOW_DB_RESET=1 npm run db:reset  # пересоздать схему public и применить миграции
npm test                      # unit/API-тесты, БД не нужна
TEST_DATABASE_URL=postgres://uyut:change-me@127.0.0.1:5432/uyut_test npm run test:db
```

`db:migrate` требует `POSTGRES_APP_PASSWORD` и выставляет пароль роли
`uyut_app`; без него команда падает до применения миграций.
`db:seed` работает под `DATABASE_URL` владельца, создаёт «Мастерскую», услуги
и рабочие часы и не перезаписывает изменённые владельцем поля. Путь к каталогу
переопределяется `WORKSHOPS_FILE` (по умолчанию `content/workshops.json`).
`db:reset` удаляет данные и всегда требует явного `ALLOW_DB_RESET=1`.
`test:db` не читает `.env`: `TEST_DATABASE_URL` передаётся явно, имя БД должно
оканчиваться на `test`, `test_tNN` или `test_audit` — отдельная БД
задачи/аудита (например, `uyut_test`, `uyut_test_t04`,
`uyut_test_audit`). Тестовый helper дополнительно отказывается
работать, если строка совпадает с `DATABASE_URL`.

В контейнере миграции запускаются отдельным сервисом `migrate` под
владельцем схемы (у `app`/`worker` владельческих прав нет):

```bash
docker compose --profile tools run --rm --no-deps migrate
```

## Маршруты

| Путь | Метод | Ответ |
|---|---|---|
| `/api/feedback` | `POST` | Приём заявки; другой метод → `405` + `Allow: POST` |
| `/api/health` | `GET`, `HEAD` | JSON health-check; другой метод → `405` + `Allow: GET, HEAD` |
| `/api/ready` | `GET`, `HEAD` | Readiness: БД, миграции, worker, outbox; `failing` → `503` |
| `/api/metrics` | `GET`, `HEAD` | Метрики по токену (US-23/T-04); без `METRICS_TOKEN` — `404`; снаружи закрыт nginx |
| `/api/*` (остальное) | любой | `404` JSON |
| Не-API | `GET`, `HEAD` | Статика |
| Не-API | остальные | `405`, файл не отдаётся |

Ответы API всегда JSON с `Content-Type: application/json; charset=utf-8` и
`Cache-Control: no-store`. Все ответы получают
`X-Content-Type-Options: nosniff` и
`Referrer-Policy: strict-origin-when-cross-origin`.

## Статика и безопасность

Стартовая директория — `PUBLIC_DIR` (локально `apps/web`, в Docker `/app/public`). Отдаёт
`sirv`; 404 — plain text `404 Not found`.

Кэш:

| Тип | `Cache-Control` |
|---|---|
| `.css`, `.js` | `public, max-age=31536000, immutable` |
| картинки, шрифты | `public, max-age=2592000` |
| `.html`, `.json`, `.xml`, `.txt`, остальное | `no-cache` |

Deny-list возвращает `404` до `sirv`. Закрыты:

- префиксы `/apps`, `/content`, `/docs`, `/tools`, `/server`, `/node_modules`, `/deploy`, `/.git`;
- `/.env`, `/.env.*`, `/.gitignore`, `/.htaccess`, `/package.json`,
  `/package-lock.json`, `/opencode.json`, `/opencode.jsonc`, `/README.md`;
- расширения `*.php`, `*.log`, `*.bak`, `*.orig`, `*.save`, `*.swp`, `*.sql`,
  `*.ini`, `*.conf`, `*.sh`, `*.service`, `*.env`, `*.pem`, `*.key`, `*.crt`,
  `*.yml`, `*.yaml`;
- dot-сегменты, кроме `/.well-known/`.

Путь канонизируется: `//` в начале → `404`; `decodeURIComponent` один раз;
повторные `/` сворачиваются; остаточные `%`, `..`, `\0`, `\` → `404`; битый
`%` → `400`. `req.url` не переписывается, второго decode нет.

## Контракт заявки

Транспорт — `POST /api/feedback`, `Content-Type: application/json` (также
принимается `application/x-www-form-urlencoded`). Тело — не больше 32 КБ.
Клиент передаёт `Idempotency-Key` заголовком: повтор с тем же ключом и теми же
данными возвращает успех без второй заявки. Без заголовка (no-JS) сервер
генерирует ключ сам.

Общие поля:

| Поле | Тип | Обязательность | Ограничение |
|---|---|---:|---|
| `formType` | hidden | да | `booking` / `event` / `certificate` |
| `_honey` | text | нет | honeypot, должен быть пустым |
| `name` | text | да | 80 символов |
| `contact` | select | нет | `Телефон` (по умолчанию) / `Telegram` / `MAX` / `E-mail` |
| `phone` | tel | да, кроме `E-mail` | 25 символов, 10–15 цифр, только цифры и разделители |
| `email` | email | да при `E-mail` | 254 символа, HTML5-regex |
| `comment` | textarea | нет | 1500 символов |
| `personalDataConsent` | checkbox | да | точное значение `Да` |

Поля режимов:

| Режим | Поле | Тип | Обязательность | Ограничение |
|---|---|---|---:|---|
| `booking` | `workshop` | hidden | нет | 120 символов; пусто = «нужна помощь с выбором» |
| `booking` | `people` | number | клиент — да, сервер пустое → `1` | целое 1–50 |
| `booking` | `date` | hidden | нет | `Y-m-d\TH:i`, 11:00–18:30, не в прошлом |
| `event` | `format` | select | да | одно из пяти значений ниже |
| `event` | `guests` | number | нет | целое 2–100 |
| `event` | `eventDate` | date | нет | `Y-m-d`, не раньше сегодня |
| `event` | `place` | text | нет | 200 символов |
| `certificate` | `sum` | number | нет | целое 500–100000, шаг 100 |

Форматы мероприятия:

- `Детский день рождения`
- `День рождения для взрослых`
- `Девичник / встреча`
- `Корпоратив`
- `Выездной мастер-класс`

Правила валидации:

- Сервер не доверяет клиенту: повторно проверяет обязательность, диапазоны,
  белые списки и длины. Молчаливого обрезания нет — только `422`.
- Поля неактивного режима не читаются. Поля неактивного канала связи тоже:
  при `contact = E-mail` не требуется `phone`, иначе не читается `email`.
- `contact` пустой → `Телефон`; неизвестное значение → `422`.
- `phone`: только цифры и телефонные разделители (`пробел`, `+`, `-`, `.`,
  `(`, `)`), 10–15 цифр. Буквы и произвольный текст отклоняются, JSON-число
  телефоном не считается. Любые пробельные символы приводятся к обычному
  пробелу. 11 цифр, начинающихся с `7` или `8`, нормализуются в
  `+7 (XXX) XXX-XX-XX`; остальные корректные номера сохраняются как введены.
- `email` — это контакт в событии, не адрес отправки почты. Значение
  обрезается по краям и нормализуется в нижний регистр (схема заявки требует
  нижний регистр для `contact_type = 'email'`).
- Почтовой отправки нет: SMTP/SPF/DKIM/DMARC в проекте не используются.
- `date` проверяется как календарная дата и время: часы 11–18, минуты `00`
  или `30`. Сравнение с «сейчас» идёт строками в `Europe/Saratov`, без
  `new Date('YYYY-MM-DDTHH:mm')`, чтобы не зависеть от TZ сервера.
- `eventDate` — календарная дата не раньше сегодняшней в `Europe/Saratov`.
- `people` пустое → `1`; `guests`, `sum`, `date`, `eventDate` остаются
  необязательными.
- `sum`: `/^\d+$/`, 500–100000, `(sum - 500) % 100 === 0`.
- `_honey` непустой → `200` без отправки в MAX (honeypot проверяется до всех
  остальных проверок).
- Чужие и неизвестные ключи игнорируются; в событие попадают только поля
  своего режима.

Пример:

```json
{
  "formType": "booking",
  "_honey": "",
  "name": "Анна",
  "contact": "Телефон",
  "phone": "+7 (908) 540-38-88",
  "workshop": "Гончарный круг",
  "people": "2",
  "date": "2026-12-05T12:00",
  "comment": "Хотим впервые",
  "personalDataConsent": "Да"
}
```

При `contact = "E-mail"` вместо `phone` передаётся `email`.

### Внутренний контракт заявки

Правила и нормализация живут в
`packages/core/src/domain/request-contract.js`; `apps/api/validate.js` — только
HTTP-адаптер: сохраняет старые тексты и `422`, а на успехе возвращает
нормализованное `value`. Контракт возвращает
`{ ok: true, value }` или `{ ok: false, code, field, message }`, где `code` —
явный код ошибки. Для старых полей `message` и `field` совпадают с каталогом
ответов `422`, чтобы `/api/feedback` не менял контракт.

`value` содержит структурированные поля для БД (`clientName`,
`contactType/contactValue`, `desiredStartAt` в UTC, `people`, `address`,
`priceSnapshot`, `serviceId`) и ссылки `serviceRef`/`resourceRef` для
разрешения справочников, а также `payload` — сырой снимок только активных
полей формы. Версию согласия контракт не выбирает и из формы не принимает:
её определяет сервер по реестру `consent_versions` в момент сохранения
(см. «Согласия и версии»). Honeypot возвращает `code = "honeypot"` до
остальных проверок и не даёт `value`.

Помимо кодов из старого каталога, внутренний контракт использует
`source_invalid`, `service_unavailable` и `reference_invalid`. Для `format`
длиннее 60 символов сохраняется прежний текст
`Поле «format» слишком длинное.` и код `format_too_long`.

### Создание заявки

`packages/core/src/services/requests.js` сохраняет нормализованное значение
T-02 одной транзакцией:

```js
const { request, created } = await createRequest(value, {
  pool,
  idempotencyKey, // обязателен; для внутреннего вызова — из операции
  actor,          // по умолчанию client для site; admin обязан передать
  now,
});
```

- В транзакции: заявка `new`, история создания, ключ идемпотентности,
  `audit_events` (`request.create`) и outbox-событие `request.created`.
  Контакт, имя и комментарий в аудит и payload не дублируются.
- Перед вставкой сервис читает активную версию согласия из `consent_versions`
  и сохраняет её в `requests.consent_version`. Нет активной версии —
  `503 consent_unavailable`, заявка не создаётся; повтор безопасен.
- `serviceId`/`serviceSlug`/`serviceRef` и `resourceRef` разрешаются по
  справочникам в БД. Отключённая услуга — `service_unavailable` (`422`);
  без сида ссылки остаются `null`, название мастер-класса — в `payload`.
- `dedupe_hint = possible_duplicate` — подсказка при совпадении контакта,
  услуги и времени. Она не блокирует создание второй заявки.
- `scope` ключа по умолчанию `requests.create`, TTL — 24 часа. Повтор с тем
  же ключом и тем же значением возвращает исходную заявку
  (`created: false`); другое значение даёт `409 idempotency_conflict`.
- Недоступная или сбойная БД откатывает транзакцию; сервис выбрасывает
  `DatabaseError` (`DB_UNAVAILABLE` для сети).
- Новые API-маршруты отвечают единым конвертом
  `{ "error": { "code", "message", "field?" } }` через
  `apps/api/errors.js`: ошибки БД — `503`, контракт — `422`, конфликт
  идемпотентности — `409`. Старый `/api/feedback` сохраняет
  `{ success, message, field }`.

`POST /api/feedback` (US-02/T-05) вызывает `createRequest` до ответа клиенту:
заявка, история, ключ идемпотентности, аудит и outbox-событие коммитятся
вместе. В MAX HTTP-слой ничего не отправляет — это делает worker по outbox.
`Idempotency-Key` берётся из заголовка; если заголовка нет (no-JS отправка),
сервер генерирует ключ. Ошибка записи в БД, включая таймаут пула, → `503`,
повтор безопасен; `RequestContractError` из сервисного слоя (например,
неактивная услуга) → `422` + `field`; при конфликте того же ключа с другими
данными — `409`.

### Правила записи (US-01/T-05)

`packages/core/src/services/rules.js` — единственный сервисный слой услуг,
рабочих часов, блокировок и настроек. HTTP-маршруты появятся в US-10/US-13;
до этого сервис используется тестами и будущими адаптерами.

- `getBookingRules(resourceId, date, { pool })` — снимок для US-03 в
  транзакции `REPEATABLE READ`: ресурс, услуги с `resourceIds`, недельные
  часы (`HH:MM`), блокировки выбранного дня без свободной заметки и автора,
  настройки. Занятость (`bookings`) сюда не входит.
- `updateService(id, patch, { pool, actor, role, expectedVersion })` — только
  `owner`; `FOR UPDATE` + `expectedVersion`, `409` при устаревшей версии.
  Меняются длительность, буферы, вместимость, цена, название, вид, адрес и
  `resourceIds`; услуга без ресурса невозможна. Повтор без реальных изменений
  не поднимает версию и не пишет аудит.
- `archiveService(id, { ..., expectedVersion, confirm })` — мягкое отключение:
  новые расчёты услугу не видят, будущие заявки/брони остаются. Без
  `confirm: true` — `422`; количество будущих `pending`/`confirmed` заявок
  возвращается в `futureCommitments`. Удаление услуги с историей не вводится.
- `setWorkingHours(resourceId, windows, ...)` — полная замена расписания.
  Окна одного дня не пересекаются, примыкание `18:00` допустимо, пустой
  список закрывает ресурс. Неизменённые окна сохраняют id.
- `addCalendarBlock`/`removeCalendarBlock` — виды `day_off`, `vacation`,
  `repair`, `sanitary`, `personal`, конец позже начала. Заметка хранится, но
  не пишется в аудит и не отдаётся в снимке доступности.
- `updateSetting(key, value, { expectedVersion })` — создание без версии,
  изменение только с ожидаемой версией; триггер хранит историю. Повтор того
  же значения — no-op, создание сериализуется advisory lock по ключу. В аудит
  идёт `valueHash`, а не сырой JSON.
- Аудит: `service.update`/`service.archive`, `working_hours.add/remove`,
  `calendar_block.add/remove`, `setting.create/update`; `source`/`channel` —
  `admin_ui`, actor — id владельца. `before`/`after` проходят whitelist.
- `getServiceStartDiagnostics(resourceId, date, { pool, now })` — диагностика
  «услуга без доступных стартов» поверх правил, без занятости; причины —
  машинные коды domain (`closed`, `outside_hours`, `service_unavailable`, …).
- Границы: длительность `1…1440` минут, буферы `0…1440`, вместимость
  `1…1000`; невалидные значения — `422`. Идентификатор не-UUID —
  `422 invalid_id`, отсутствующая сущность — `404`, версия — `409`, не
  `owner` — `403`.

### Согласия и версии (US-24/T-01)

Реестр — `consent_versions` (`packages/core/migrations/0009_consent_versions.sql`).
Запись: `version` (дата редакции `YYYY-MM-DD`), `document_url` на неизменяемую
копию текста, `approved_by`, `approved_at`. Таблица append-only: `UPDATE`,
`DELETE` и `TRUNCATE` отклоняются триггером.

- Активна последняя по `approved_at` редакция; отдельного флага нет. Новая
  редакция добавляется обычным `INSERT` и не переписывает старые строки.
  `approved_at` — дата утверждения, а не отложенного вступления в силу:
  не ставьте её в будущем, иначе редакция станет активной сразу.
- У каждой версии свой неизменяемый адрес `/consent-<version>.html`;
  `/consent.html` показывает действующую редакцию и совпадает по тексту с
  копией активной версии (проверяется integration-тестом). Новую редакцию
  добавляйте после выката образа с её текстом: миграции применяются раньше
  приложения, и иначе старый образ начнёт сохранять новую версию.
- `requests.consent_version` ссылается на реестр (`NOT VALID` FK): старые
  строки не блокируют выкат, новые версии проверяются. У каждой заявки
  сохраняется та редакция, что была активна в момент создания.
- Тексты `privacy.html`, `consent.html`, `user-agreement.html` описывают
  политику R1: хранение в PostgreSQL на VDS в РФ, 12 месяцев после
  мероприятия/последнего контакта, аудит — 12 месяцев, логи и бэкапы —
  30 дней. Автоматическое исполнение сроков — US-24/T-02 (выкачен 2026-12-06);
  тексты опубликованы после его выката. US-24/T-03 (отзыв/удаление) вынесен
  из R1 решением владельца 2026-12-06 — «не забыть закрыть»
  ([`RELEASE-1.md`](booking/RELEASE-1.md#12-отложено-из-r1-не-забыть-закрыть));
  до его реализации `owner` обрабатывает обращения вручную. Голос,
  AI и внешние ASR/LLM в R1 не используются.

### Хранение и retention (US-24/T-02)

Политика — `retention_policy` (`packages/core/migrations/0010_retention.sql`):
`data_type`, `retention` (интервал; `NULL` — бессрочно), `action`
(`delete`/`anonymize`/`keep`), `handler` (`db`/`external`), основание,
механизм внешнего обработчика, утвердивший и дата. Сид R1: заявки и брони —
12 месяцев с обезличиванием, аудит — 12 месяцев, истёкшие ключи
идемпотентности — по `expires_at`, логи и бэкапы — 30 дней; редакции
согласия — бессрочно.

Джоба — `packages/core/src/services/retention.js`, запуск:
`node apps/worker/cli.js retention [--apply] [--batch-size N] [--types a,b]`.
Без `--apply` — dry-run, который не пишет `retention_state`: состояние
относится к последнему реальному применению.

- По умолчанию **dry-run**: считает кандидатов и ничего не меняет; `--apply`
  выполняет удаление/обезличивание пачками (по умолчанию 100, максимум 1000).
  Повторный запуск идемпотентен.
- `pg_try_advisory_lock(727002)` — второй запуск возвращает `status=locked`
  (CLI — код 75), параллельных изменений нет; lock освобождается в `finally`.
- Заявки обезличиваются только в финальных статусах (`declined`, `cancelled`,
  `completed`, `no_show`) и если `GREATEST(updated_at, desired_start_at)` старше
  срока. Активные (`new`, `conflict`, `pending`, `confirmed`) пропускаются и
  попадают в отчёт как `skippedActive`. Меняются `client_name`,
  `contact_value`, `comment`, `address`, `payload`; версия растёт, история и
  аудит остаются, `consent_version` не меняется (триггер US-24/T-01).
- Аудит append-only: обычный `DELETE` запрещён. Джоба выставляет
  transaction-local `uyut.audit_retention_before`, и триггер пропускает
  удаление только строк старше cutoff. Cutoff не может быть мягче
  утверждённой политики (сравнение с `now() - retention` в триггере), иначе
  одна настройка удалила бы свежий аудит. `UPDATE`/`TRUNCATE` запрещены
  всегда.
- `idempotency_keys` удаляются по `expires_at`, а не по `created_at + срок`:
  живые ключи не затрагиваются (TD-012 закрыт).
- `logs`/`backups` — `handler=external`: 30 дней логов обеспечивают
  `deploy/journald/uyut.conf` (systemd-journald) и `deploy/logrotate/uyut`,
  бэкапов — `deploy/backup.sh`; джоба только отражает это в отчёте.
- Обезличивание заявки — псевдонимизация: имя, контакт, комментарий, адрес и
  `payload` удаляются, но номер, услуга, дата и количество остаются для
  истории и отчётов. `request_status_history` остаётся; очистка её причины —
  T-03/TD-016. Более строгая анонимизация — T-03.
- `retention_state` — последний **apply** (dry-run его не перетирает):
  статус, отчёт, частичные счётчики при сбое. Метрики —
  `uyut_retention_last_run_success`,
  `uyut_retention_last_run_age_seconds`,
  `uyut_retention_last_affected_total`,
  `uyut_retention_type_affected_total{data_type,action}`. В отчёт и метрики
  попадают только типы, счётчики и технические коды, без ПДн.

Runbook — [`retention-runbook.md`](retention-runbook.md).

### Аудит и маскирование

Источник истины — `audit_events` (`packages/core/migrations/0002_core_rules.sql`,
`0004_audit_store.sql`). Таблица append-only: триггеры отклоняют `UPDATE`,
`DELETE` и `TRUNCATE`; у `PUBLIC` нет прав. Retention — отдельная задача с
явным основанием (US-24), не обычный DML.

Поля:

| Поле | Смысл |
|---|---|
| `actor`, `source` | кто (id/роль, не имя) и через какой источник: `admin_ui`, `max_callback`, `max_text`, `system`, `ai` |
| `channel` | транспорт: `admin_ui`, `max`, `max_text`, `site`, `system`, `ai`; `NULL` у старых строк |
| `action`, `entity_type`, `entity_id` | технический код действия и сущность |
| `before`, `after` | только разрешённые поля сущности, контакты замаскированы |
| `context` | технические коды (`reason_code`, `intent`, `tool`, `result`), без свободного текста |
| `input_hash` | sha256 сырого ввода AI/текста, нижний hex; обязателен для `source=ai`/`max_text` |
| `confirmed_by` | идентификатор подтвердившего администратора, не имя и не e-mail |

`appendAudit(client, event)` (`packages/core/src/db/audit.js`) принимает только
клиент из `withTransaction`: `withTransaction` выставляет явный
transaction-маркер и снимает его до возврата клиента в пул. Клиент вне
транзакции, пул или сохранённый после транзакции клиент отклоняются, поэтому
изменение и аудит коммитятся или откатываются вместе (TD-007).

Правила записи:

- `before`/`after` проходят whitelist по `entity_type` (`request`, `service`,
  `resource`, `working_hours`, `calendar_block`, `setting`, `outbox_event`);
  неизвестное поле — ошибка вызывающего кода. У услуги разрешены `resourceIds`,
  у настройки — только `valueHash`, а не сырое `value`. Имя клиента, контакт,
  комментарий, адрес и свободный текст в whitelist не входят. Новая сущность
  или поле добавляются в `AUDIT_ENTITY_FIELDS` в задаче, которая вводит аудит
  этой сущности.
- Телефоны и e-mail маскируются до вставки: `+7 *** ** 88`,
  `a***@example.ru`. Маска применяется и к разрешённым текстовым полям
  (например, названию услуги); UUID и hex-идентификаторы не считаются
  телефоном.
- `context` принимает только технические коды: строчные ключи, значения без
  пробелов, `@`, `+`, заглавных и кириллицы. Телефоноподобные строки и числа
  отклоняются отдельно. Причину в свободной форме писать нельзя — используйте
  `reason_code`.
- `input_hash` считается `hashAuditInput(value)`; сырой ввод AI/текста в
  таблицу не пишется.

Минимальные метрики R1 — `getAuditStats(pool, { from, to })`
(`packages/core/src/services/audit.js`): количество событий, разбивка и доля
источников за полуинтервал `[from, to)`. Счётчик ошибок записи
`getAuditWriteErrors()` (`packages/core/src/db/audit.js`) и экспорт
`uyut_audit_events`/`uyut_audit_write_errors_total` реализованы в US-23/T-04
(TD-015); алерты — US-23/T-05.

Проверки: `packages/core/test/unit/audit.test.js` (whitelist, маскирование,
context, `input_hash`) и `packages/core/test/audit-store.test.js` (миграция,
rollback вместе с изменением, запрет update/delete, маскирование, метрики).
Существующий `createRequest` пишет аудит `request.create` в той же транзакции.

### Outbox и события

Очередь `outbox_events` (`packages/core/migrations/0005_outbox.sql`) хранит
события, которые нельзя терять при рестарте процесса. Producer
(`enqueueOutbox`, `packages/core/src/db/outbox.js`) пишет событие в той же
транзакции, что и изменение домена, и не отправляет сообщения сам. Worker
(`packages/core/src/services/outbox-worker.js`, процесс `apps/worker`) забирает
события и передаёт их адаптеру `deliver(event)`
(`packages/max/src/delivery.js`). Адаптер читает заявку по
`requestId`, рендерит текст общим модулем и отправляет через общий клиент MAX.

Поля:

| Поле | Смысл |
|---|---|
| `type`, `version` | тип из каталога и версия контракта payload |
| `payload` | только IDs, статусы и технические коды; ПДн нет; worker очистит после успешной отправки (T-03) |
| `status` | `pending`, `sent`, `failed`, `dead` |
| `attempts`, `next_attempt_at` | счётчик попыток и время следующей попытки |
| `claim_seq` | fencing-токен worker'а: растёт при каждом захвате, не сбрасывается ручным повтором |
| `last_error` | причина последней ошибки без секретов |
| `dedupe_key` | уникальный идентификатор бизнес-факта, а не попытки доставки |
| `occurred_at`, `created_at`, `sent_at` | время факта, постановки в очередь и успешной отправки |

Контракт события — `{ type, version, dedupeKey, payload, occurredAt }`;
`normalizeOutboxEvent` (`packages/core/src/domain/outbox-events.js`) проверяет
его по каталогу до SQL:

| Тип | Версия | Payload |
|---|---:|---|
| `request.created` | 1 | `requestId`, `status`, `source`, `formType`, `serviceId`, `resourceId` |
| `request.status_changed` | 1 | `requestId`, `from`, `to`, `version` |
| `alert.raised` | 1 | `code`, `severity` |

- Неизвестный тип, версия, поле события или payload — ошибка вызывающего кода.
  Поля вроде `clientName`, `contactValue`, `comment` в каталог не входят,
  поэтому ПДн не попадают в очередь; потребитель читает их по `requestId`.
- `enqueueOutbox` принимает только клиент из `withTransaction`, как и
  `appendAudit`. Изменение, аудит и событие коммитятся или откатываются вместе.
- Повтор с тем же `dedupe_key` — не ошибка и не второе событие:
  `INSERT ... ON CONFLICT (dedupe_key) DO NOTHING` возвращает `null`.
  Форматы: `request.created:<requestId>`,
  `request.status_changed:<requestId>:<version>` и
  `alert.raised:<код>:<epoch отправки>` (US-23/T-05); no-op перехода события
  не создаёт.
- Минимальные метрики R1 — `getOutboxStats(pool, { from, to })`
  (`packages/core/src/services/outbox.js`): созданные события по типам и
  статусам за `[from, to)`, и `getOutboxWriteErrors()`
  (`packages/core/src/db/outbox.js`): кумулятивные ошибки записи по
  техническому коду без SQL и ПДн. Lag, attempts, dead-letter, возраст
  старейшего события и ошибки worker'а — `getOutboxQueueStats` и
  `getOutboxWorkerErrors` (T-03); экспорт — `/api/metrics` (US-23/T-04),
  алерты — US-23/T-05, расширенные тесты сбоев — US-05/T-06.
- Retention outbox — `pruneSentOutboxEvents(pool, { sentBefore, dryRun,
  limit })` (`packages/core/src/services/outbox.js`): удаляет только
  `status = 'sent'` с `sent_at < sentBefore` (возраст от доставки, не от
  создания), пачками. `dryRun` по умолчанию, `pending`/`failed`/`dead` не
  выбираются. Частичный индекс — `0007_outbox_sent_retention_idx.sql`.
  Удаление освобождает `dedupe_key`: окно producer-идемпотентности ограничено
  сроком хранения (TD-027). Срок, политика и расписание — US-24/T-02.
- `booking.*`, `digest.*` и `reminder.*` добавляются вместе со своими
  producer'ами в US-04 и US-09; контракт события от этого не меняется.

### Worker outbox

Worker — отдельный процесс `apps/worker` с циклом и graceful shutdown.
Бизнес-логика и SQL живут в `packages/core`, процесс только собирает пул,
адаптер доставки и цикл.

- **Выборка.** `claimOutboxBatch` одной транзакцией берёт до `OUTBOX_BATCH_SIZE`
  событий `pending`/`failed` с `next_attempt_at <= now()` через
  `FOR UPDATE SKIP LOCKED`. Два worker'а не возьмут одну строку.
- **Аренда.** На время обработки `next_attempt_at` сдвигается на
  `OUTBOX_LEASE_MS` и продлевается непосредственно перед каждой доставкой.
  Если процесс упал, после аренды событие снова готово. `attempts` растёт при
  каждом захвате — это попытки, а не успешные отправки. Если одна доставка
  длится дольше аренды, at-least-once допускает повтор; `dedupeKey` передаётся
  адаптеру.
- **Fencing.** Запись результата и продление аренды проверяют `claim_seq`,
  который растёт при каждом захвате и не сбрасывается ручным повтором
  dead-letter. Старая аренда не может перезаписать `sent`/`failed`/`dead`
  новой.
- **Результат.** Успех: `sent`, `sent_at`, `payload = '{}'`; метаданные и
  `dedupe_key` остаются. Временная ошибка: `failed`, `next_attempt_at` с
  экспоненциальной задержкой и jitter ±20% (`OUTBOX_RETRY_BASE_MS`,
  `OUTBOX_RETRY_MAX_MS`). Постоянная ошибка или `attempts >=
  OUTBOX_MAX_ATTEMPTS`: `dead`, `last_error` — только технический код.
- **Классификация.** 408/425/429/5xx и коды сети/таймаута — retry; остальные
  4xx и `payload`/`access`/`too_long` — permanent. `MaxNotConfiguredError`
  (401/нет токена) сводится к permanent `max_config`. Адаптер может явно
  передать `retryable`. Неизвестная ошибка считается временной, пока не
  исчерпаны попытки: событие не теряется, но и не зацикливается.
- **Доставка.** Адаптер `createMaxDelivery` обрабатывает `request.created`
  (текущий формат уведомления формы), `request.status_changed` (короткое
  сообщение с номером и статусом до карточек US-07) и `alert.raised`
  (actionable-текст из каталога `ALERT_TEXTS`: код, уровень, что сломано,
  что проверить, ссылка на runbook — US-23/T-05).
  Заявка читается из БД по `requestId`: контактов и текста в payload outbox
  нет. Неизвестный тип, отсутствующая заявка и некорректный payload —
  постоянные ошибки (`unsupported_type`, `request_missing`,
  `invalid_payload`), а не бесконечный retry.
- **Идемпотентность.** Гарантия — at-least-once. Адаптер держит in-memory
  карту `dedupeKey` → результат: повтор в том же процессе не отправляет
  второе сообщение, ошибка удаляет ключ для честного retry. После рестарта
  карта пуста; durable-дедупликация через `message_id` появится с карточками
  US-07 (см. TD-020).
- **Метрики.** `getOutboxQueueStats` — количество по статусам, `due`,
  `exhausted`, возраст старейшего неотправленного, ближайшая попытка и
  максимум `attempts`. `getOutboxWorkerErrors` — кумулятивные ошибки worker'а
  по техническому коду. Экспорт — `/api/metrics` (US-23/T-04), алерты —
  US-23/T-05, расширенные тесты сбоев — US-05/T-06.
- **Dead-letter.** `retryDeadOutboxEvent(pool, id, { actor, role })` принимает
  только `admin`/`owner`, переводит `dead` в `failed` с `attempts = 0` и пишет
  аудит `outbox.dead_retry` в той же транзакции. HTTP/UI — US-13.
- **CLI.** `npm run worker:stats`; `npm run worker:retry -- <id> --actor <id>
  --role admin|owner`. Для запуска процесса нужны `APP_DATABASE_URL`,
  `MAX_BOT_TOKEN` и `MAX_CHAT_ID`; без настроенного MAX worker завершается на
  старте, чтобы не переводить события в `dead` с кодом `max_config`.
- **Конфигурация.** `APP_DATABASE_URL` (в production обе строки — роль
  `uyut_app`); MAX-переменные из раздела «Клиент MAX»;
  `OUTBOX_POLL_MS` (1000), `OUTBOX_BATCH_SIZE` (20), `OUTBOX_LEASE_MS` (60000),
  `OUTBOX_MAX_ATTEMPTS` (8), `OUTBOX_RETRY_BASE_MS` (1000),
  `OUTBOX_RETRY_MAX_MS` (300000), `OUTBOX_HEARTBEAT_MS` (30000).
- **Сбои.** 429/5xx/timeout остаются `failed` с payload и повторяются после
  backoff; 401/403 и `payload`/`access` — `dead` без бесконечных попыток.
  Падение между успешным `deliver` и `markOutboxSent` оставляет событие
  повторяемым; в одном процессе повтор гасит in-memory dedupe по `dedupeKey`.
  После рестарта карта пуста и повтор снова уходит в MAX — известное
  ограничение R1 (TD-020), зафиксированное отдельным тестом. Два worker'а не
  доставляют одно событие дважды (`SKIP LOCKED`).
- **Логи.** Только тип события и технический код (`outbox.retry`,
  `outbox.dead`, `worker.heartbeat`); текст события, контакты, токен и chat id
  не логируются.

Проверки: `packages/core/test/unit/outbox-worker.test.js` (коды, retry,
классификация), `packages/core/test/outbox-worker.test.js` (схема, аренда,
SKIP LOCKED, повторы, dead, max attempts, ручной повтор, метрики, shutdown).
Доставка: `packages/max/test/delivery.test.js` (рендер из БД,
dedupe, постоянные ошибки, отсутствие ПДн в логах) и
`packages/max/test/integration/outbox-delivery.test.js` (фейковый MAX,
200/429/503/timeout/401/403, падение после `deliver` в том же процессе и
после рестарта, два worker'а, метрики, отсутствие ПДн, очистка payload).
Retention: `packages/core/test/outbox-retention.test.js` (dry-run, граница по
`sent_at`, пачки, сохранность неотправленных).

Проверки: `packages/core/test/unit/outbox-events.test.js` (каталог, формы
payload, отсутствие ПДн, `dedupeKey`, `occurredAt`),
`packages/core/test/unit/outbox.test.js` (transaction-маркер, SQL, повтор) и
`packages/core/test/outbox-producer.test.js` (миграция и ограничения,
создание заявки, повтор, переход статуса, откат, метрики).

### Переходы статусов заявки

Матрица и маскирование причины живут в
`packages/core/src/domain/request-status.js`, транзакция — в
`transitionRequest` (`packages/core/src/services/requests.js`):

```js
const { request, changed, event } = await transitionRequest(id, to, {
  pool,
  actor,          // кто меняет: admin-id, client, system
  source,         // site/admin/admin_ui/max_callback/max_text/system/ai
  reason,         // необязательный; контакты маскируются
  inputHash,      // sha256 сырого ввода для source=ai/max_text
  expectedVersion,
  now,
});
```

Разрешённые переходы:

| Из | В |
|---|---|
| `new` | `pending`, `conflict`, `declined` |
| `pending` | `confirmed`, `declined`, `cancelled`, `conflict` |
| `conflict` | `pending`, `declined`, `cancelled` |
| `confirmed` | `completed`, `no_show`, `cancelled` |
| `declined`, `cancelled`, `completed`, `no_show` | нет |

- Одна транзакция: `SELECT ... FOR UPDATE`, проверка статуса и
  `expectedVersion`, `UPDATE` с `version + 1`, строка
  `request_status_history`, аудит `request.status_change` и outbox-событие
  `request.status_changed`. `first_response_at`
  выставляется при первом переходе из административного источника
  (`admin`, `admin_ui`, `max_callback`, `max_text`) или подтверждённой
  AI-команды (`ai`), если ещё пуст, и дальше не перезаписывается; системные и
  клиентские переходы его не запускают.
- Повтор в тот же статус — no-op: история, аудит, outbox и версия не меняются.
  Устаревшая `expectedVersion` в повторе всё равно даёт `409`, чтобы клиент
  перечитал заявку.
- Ошибки: `404 not_found`, `409 invalid_transition`, `409 version_conflict`.
  Тексты не раскрывают SQL и ПДн.
- История append-only, поэтому причина очищается до вставки: телефон,
  e-mail, полное имя клиента и его части заменяются на `[телефон]`,
  `[email]`, `[имя]`. Системные и автоматические источники передают коды
  (`slot_conflict`), они проходят без изменений. В аудит причина не
  дублируется — только статус и версия. Для `source=ai`/`max_text` передайте
  `inputHash` сырого ввода (US-05/T-01): сам текст в аудит не попадает.
- `changed: false` и `event: null` — повтор; успешный переход возвращает
  доменный факт `{ requestId, from, to, actorId, source, reason }` и пишет
  `request.status_changed` в outbox в той же транзакции.

### Поиск заявок и метрики очереди

Сервисный уровень (US-02/T-06), HTTP-маршруты появятся в US-11/US-13:

```js
const { items, total, limit, offset } = await searchRequests(
  { number, name, contact, statuses, formType, source,
    createdFrom, createdTo, desiredFrom, desiredTo, limit, offset },
  { pool },
);
const stats = await getRequestQueueStats(pool, { now });
```

(`packages/core/src/services/request-search.js`.)

- Контракт и нормализация — `domain/request-search.js`: неизвестные фильтры
  отклоняются; полный телефон/e-mail нормализуется как при сохранении и
  ищется точно, часть номера/адреса и имя — подстрочно (ILIKE, триграммы
  `pg_trgm`, миграция `0013`). Диапазоны дат полуоткрытые `[from, to)`.
- Пагинация offset/limit: дефолт 20, максимум 100, глубина `offset + limit`
  не глубже 10 000. Сортировка стабильная: `created_at DESC, id DESC`.
  Страница и `total` — два индексных запроса (`buildSearchQuery`,
  `buildSearchCountQuery`), не N+1.
- `RequestListItem` (`mapRequestListItem`) без `contact_value`, `comment`,
  `payload`, `address`; признаки `noResponse` (`first_response_at` пуст и
  статус `new`) и `possibleDuplicate` (`dedupe_hint`) вычисляются.
- Метрики очереди: `statusCounts`, `total`, `duplicates`, `untriaged`
  (`new/conflict/pending`), `oldestUntriagedAgeSec`. Подключены к
  `collectMetrics` (секция `requests`) и Prometheus-рендеру. Ошибки записи
  заявок — кумулятивный счётчик процесса `getRequestWriteErrors` по
  техническому коду, как у outbox/аудита.
- Проверки: `packages/core/test/unit/request-search.test.js` (контракт,
  DTO), `packages/core/test/requests-search.test.js` (фильтры, пагинация,
  признаки, метрики, ПДн, ошибки записи),
  `packages/core/test/requests-search-performance.test.js` (100k заявок,
  EXPLAIN без Seq Scan, бюджет времени). Агрегат метрик сканирует таблицу
  целиком — TD-051.

## Ответы API

Успех:

```json
{ "success": true, "message": "Заявка передана оператору." }
```

Ошибка валидации:

```json
{ "success": false, "message": "Укажите корректный номер телефона.", "field": "phone" }
```

`field` есть у `422` и у `400` при неверном `Idempotency-Key`. Публичный
ответ не содержит ID заявки: по ключу нельзя получить имя, контакт или
комментарий.

| Код | Когда | Текст |
|---:|---|---|
| `200` | заявка сохранена или сработал honeypot | «Заявка передана оператору.» |
| `400` | битый JSON/UTF-8, не объект, неверный `Idempotency-Key` | «Некорректные данные формы.» |
| `403` | чужой/`null`/битый `Origin` | «Недопустимый источник заявки.» |
| `404` | неизвестный `/api/*` | «Не найдено.» |
| `405` | неверный метод API | «Используйте форму на сайте.» |
| `409` | тот же `Idempotency-Key` с другими данными | «Заявка уже была отправлена. Чтобы изменить данные, позвоните в мастерскую.» |
| `413` | тело больше 32 КБ | «Слишком большой запрос.» |
| `415` | неподдерживаемый `Content-Type` | «Формат запроса не поддерживается.» |
| `422` | ошибка поля | текст из каталога ниже + `field` |
| `429` | превышен rate limit | «Слишком много заявок. Попробуйте позже или позвоните в мастерскую.» + `Retry-After` |
| `500` | непредвиденное исключение | «Внутренняя ошибка. Позвоните в мастерскую.» |
| `503` | `APP_DATABASE_URL` не задан | «Отправка заявок пока не настроена. Пожалуйста, позвоните в мастерскую.» |
| `503` | БД недоступна или запись откатилась | «Не удалось отправить заявку. Позвоните в мастерскую или повторите попытку позже.» |

Тексты `422`:

| Поле | Ситуация | Текст |
|---|---|---|
| `formType` | нет/неизвестен | «Выберите тип заявки.» |
| `personalDataConsent` | не `Да` | «Необходимо согласие на обработку персональных данных.» |
| `name` | пусто | «Укажите имя.» |
| `name` | > 80 | «Поле «Имя» слишком длинное.» |
| `contact` | неизвестное значение | «Выберите способ связи.» |
| `phone` | пусто | «Укажите телефон.» |
| `phone` | не 10–15 цифр или посторонние символы | «Укажите корректный номер телефона.» |
| `phone` | > 25 | «Поле «Телефон» слишком длинное.» |
| `email` | пусто при `E-mail` | «Укажите адрес электронной почты.» |
| `email` | невалидный | «Укажите корректный адрес электронной почты.» |
| `email` | > 254 | «Поле «E-mail» слишком длинное.» |
| `format` | нет/не из списка | «Выберите формат мероприятия.» |
| `people` | вне 1–50 | «Укажите количество участников от 1 до 50.» |
| `guests` | вне 2–100 | «Укажите количество гостей от 2 до 100.» |
| `sum` | вне правил | «Укажите сумму сертификата от 500 до 100 000 ₽ (шаг 100 ₽).» |
| `date` | формат/слот | «Укажите корректную дату и время.» |
| `date` | прошлое | «Дата и время не могут быть в прошлом.» |
| `eventDate` | формат/календарь | «Укажите корректную дату.» |
| `eventDate` | прошлое | «Дата не может быть в прошлом.» |
| `serviceId` | услуга найдена, но неактивна | «Услуга недоступна.» |
| `workshop` | > 120 | «Поле «Мастер-класс» слишком длинное.» |
| `place` | > 200 | «Поле «Место проведения» слишком длинное.» |
| `comment` | > 1500 | «Поле «Комментарий» слишком длинное.» |

Клиент дополнительно показывает «Укажите дату.» и «Укажите время.» для
неполной пары дата+время. Сообщения сервера выводятся как текст, не HTML.

## Origin, тело и rate limit

- **Origin.** Нет `Origin` → запрос разрешён. Есть → `new URL()`; мусор и
  `null` → `403`, не `500`. В production требуется полное совпадение с
  `SITE_ORIGIN` (схема + host). В development/test допускается host, равный
  `Host` запроса, или `SITE_ORIGIN`.
- **Тело.** `Content-Length` или фактический поток больше 32 КБ → `413`.
  Media type ровно `application/json` или
  `application/x-www-form-urlencoded` (charset допускается) → иначе `415`.
  UTF-8 декодируется с `fatal: true`. JSON должен быть plain object;
  form-urlencoded при повторных ключах берёт последнее значение. Тело не
  логируется.
- **Rate limit.** Скользящее окно в памяти процесса: по умолчанию 20 заявок
  за 10 минут на IP. Проверяется до чтения тела; при превышении — `429` и
  `Retry-After`. Старые записи периодически чистятся. IP берётся из
  `req.socket.remoteAddress`; `X-Forwarded-For` — только при `TRUST_PROXY=1`
  и только первый элемент. nginx перезаписывает XFF `$remote_addr`, поэтому
  клиент не может подделать IP. IP не логируется.
- **Логи.** Только класс/код события (`max.send status=... code=...`,
  `feedback db=...`, `feedback request=...`, `feedback contract=...`). Не
  логируются токен, chat id, текст события, телефон, e-mail, тело запроса.

## Событие в MAX

Сообщение отправляется как `format: "html"`. Пользовательские значения
экранируются (`&`, `<`, `>`), переносы строк схлопываются в пробел.

Шаблон:

```text
<b><иконка> <тип>: <тема></b>
Желаемые дата и время: ...   (booking)
Количество участников: ...   (booking)
Желаемая дата: ...           (event)
Количество гостей: ...       (event)
Место проведения: ...        (event)
Комментарий: ...             (если есть)

Имя: ...
<Способ связи>: ...          (только выбранный канал)
```

- Типы: `booking` — «Запись на мастер-класс/курс» 🎨;
  `event` — «Заявка на мероприятие» 🎉;
  `certificate` — «Заявка на подарочный сертификат» 🎁.
- Тема в заголовке: мастер-класс (пусто → «нужна помощь с выбором»), формат
  мероприятия, сумма `N ₽` (если суммы нет — заголовок без темы).
- Даты: `DD.MM (дд) HH:mm`; год добавляется, только если отличается от
  текущего. Время — `Europe/Saratov`.
- Служебных строк нет: ни `feedback.created`, ни даты заявки, ни строки
  согласия.
- Пустая строка перед контактами ставится всегда.
- Максимум 4000 символов. При превышении текст обрезается до 3997 + `…`,
  в лог пишется `max.message_truncated` без PII.

## Клиент MAX

Клиент и MAX-часть конфигурации общие для API (health) и worker
(`packages/max/src/client.js`, `packages/max/src/config.js`), чтобы не
появилось два лимитера с разными настройками. Заявки отправляет только worker
по outbox; API и CLI используют клиент для health и ручных проверок.

- База: `https://platform-api2.max.ru` (старый `platform-api.max.ru` не
  используется). База зафиксирована в коде и в env не выносится.
- Авторизация: заголовок `Authorization: <MAX_BOT_TOKEN>`; токен не в query.
- Отправка: `POST /messages?chat_id=<id>&disable_link_preview=true`, тело
  `{ "text": "...", "format": "html" }`. `notify` не выключается.
- Текст — до 4000 символов.
- Очередь сериализует отправки: не чаще одного сообщения в 600 мс (запас к
  лимиту 2 msg/s). `MAX_QUEUE_LIMIT` — максимум ожидающих; `MAX_QUEUE_WAIT_MS`
  — дедлайн ожидания; `MAX_REQUEST_TIMEOUT_MS` — таймаут одного запроса.
- Клиент сам не ретраит: повтор без дедупликации может создать дубль. В
  worker повтор делает outbox по расписанию; API в MAX не отправляет и
  отвечает `503` только при ошибке записи заявки в БД.
- Тело ответа читается всегда, чтобы не течь сокетами. `200` с
  `success: false` или не-JSON телом считается ошибкой доставки.
- Очередь клиента в памяти; у worker её заменяет outbox в PostgreSQL, поэтому
  рестарт процесса не теряет события.

Коды MAX (worker/CLI):

| Ответ MAX | Результат |
|---|---|
| `200`, JSON `success !== false` | успех |
| `200`, `success: false` | `MaxDeliveryError`, permanent для outbox |
| `200`, не-JSON тело | `MaxDeliveryError('delivery')`, retry |
| `401` | `MaxNotConfiguredError`, permanent (токен) |
| `400` | `MaxDeliveryError('payload')`, permanent |
| `403`, `404` | `MaxDeliveryError('access')`, permanent |
| `429`, `5xx`, сеть, таймаут | `MaxDeliveryError('delivery')`, retry |

`queue_full`, `queue_timeout`, `too_long`, `shutdown` — внутренние коды
`MaxDeliveryError`; в worker они классифицируются как retry/permanent, а не
отдаются HTTP-клиенту.

## Health и завершение

`GET /api/health`:

```json
{
  "status": "ok",
  "maxConfigured": true,
  "queueDepth": 0,
  "activeRequests": 0,
  "draining": false
}
```

Health не пингует MAX и не раскрывает токен/chat id. `activeRequests`
считает только `/api/feedback`: статика и health не мешают drain. API больше
не отправляет в MAX, поэтому `queueDepth` здесь всегда 0; реальная очередь —
outbox worker'а (метрики US-23).

### Readiness (US-23/T-03)

`GET /api/ready` — что именно сломалось: БД, миграции, worker или очередь.
`ok`/`degraded` → `200`, `failing` → `503`. Другой метод → `405` +
`Allow: GET, HEAD`.

```json
{
  "status": "ok",
  "checks": {
    "db": { "status": "ok" },
    "migrations": { "status": "ok", "applied": 8 },
    "worker": { "status": "ok", "ageSec": 12 },
    "outbox": { "status": "ok", "pending": 0, "failed": 0, "dead": 0, "oldestPendingAgeSec": 0 }
  },
  "durationMs": 4
}
```

Проверки и коды:

| Проверка | Код | Статус | Смысл |
|---|---|---|---|
| БД | `db_not_configured` | failing | `APP_DATABASE_URL` не задан |
| БД | `db_unavailable` | failing | соединение не удалось; остальные проверки не выполняются |
| Миграции | `migrations_missing` | failing | нет `schema_migrations` или она пуста |
| Миграции | `migrations_pending` | degraded | схема старше миграций образа (`applied` < `expected`) |
| Worker | `worker_no_heartbeat` | failing | worker ни разу не писал heartbeat |
| Worker | `worker_heartbeat_stale` | failing | heartbeat старше `READY_HEARTBEAT_MAX_AGE_MS` (90 с) |
| Worker | `worker_monitoring_disabled` | ok | `READY_HEARTBEAT_MAX_AGE_MS=0` — проверка отключена |
| Outbox | `outbox_overflow` | failing | `pending + failed` > `READY_OUTBOX_MAX_PENDING` (1000) |
| Outbox | `outbox_lag` | degraded | старейшее неотправленное старше `READY_OUTBOX_MAX_LAG_SEC` (900 с) |
| Любая | `ready_failed` | failing | непредвиденный сбой проверки (в лог — только класс ошибки) |

**Отсутствие событий в outbox — не сбой**: пустая очередь даёт `ok`.
Dead-letter отслеживается метриками/алертами US-23/T-04/T-05, а не readiness.

Heartbeat: worker каждые `OUTBOX_HEARTBEAT_MS` (30 с) обновляет
`worker_heartbeats.last_seen_at` в БД (upsert с `GREATEST` — рассинхрон часов
не отбрасывает свежесть назад). `OUTBOX_HEARTBEAT_MS=0` отключает запись
heartbeat; чтобы при этом readiness не падал на отсутствии свежести, задайте
`READY_HEARTBEAT_MAX_AGE_MS=0` (проверка worker пропускается,
`worker_monitoring_disabled`). CLI `health` при `OUTBOX_HEARTBEAT_MS=0`
пропускает проверку сам.

Отдельный health worker'а — `node apps/worker/cli.js health` (docker
healthcheck): проверяет **только БД и свежесть heartbeat** — переполнение
очереди и миграции не отказ worker'а. `failing` → код 1, `degraded` → код 0
(процесс жив).

Публичный `/api/ready` кэшируется на 5 с: повторные GET в пределах TTL не
ходят в БД (`durationMs` при кэш-попадении — время отдачи кэша).

Ответ не содержит секретов, SQL, стеков и ПДн: только технические коды и
счётчики. Счётчики частоты health/ready, длительность проверок и 5xx доступны
через `handler.stats` и экспортируются в `/api/metrics` (US-23/T-04).

- `SIGUSR2` — drain: новые заявки получают `503`, статика работает, очередь
  MAX отклоняется.
- `SIGTERM`/`SIGINT` — `server.close()`, пул БД закрывается, очередь
  отклоняется, активный fetch не отменяется: ему дают завершиться или упасть
  по таймауту. Принудительный exit 1 — через `MAX_REQUEST_TIMEOUT_MS + 5000`.
- `unhandledRejection` логируется, но не подменяет обработчик запроса.

### Метрики (US-23/T-04)

`GET /api/metrics` — числа для алертов US-23/T-05 и разбора инцидентов.
Дашборд не входит; формат — JSON или Prometheus text exposition.

Доступ:

- Без `METRICS_TOKEN` маршрут неотличим от неизвестного `/api/*` (`404`).
- С токеном: `Authorization: Bearer <METRICS_TOKEN>` или `X-Metrics-Token`.
  Без/неверный токен — `401` в едином конверте `{ error: { code, message } }`;
  сравнение за постоянное время (`timingSafeEqual` по sha256).
- nginx снаружи отдаёт JSON-404, идентичный ответу Node для неизвестного
  `/api/*` (`location = /api/metrics`): scrape только из внутренней сети,
  например с хоста VDS. Токен передаётся через stdin, а не аргументом:
  argv процессов виден через `/proc` любому локальному пользователю
  (тот же приём использует `deploy/alerts.sh`):

  ```bash
  printf '%s\n' "$METRICS_TOKEN" | docker compose exec -T app node -e '
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => { input += c; });
    process.stdin.on("end", async () => {
      const token = input.split("\n")[0].trim();
      const r = await fetch("http://127.0.0.1:3000/api/metrics?format=prometheus", {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) process.exit(1);
      process.stdout.write(await r.text());
    });
  '
  ```

- Другой метод — `405` + `Allow: GET, HEAD`. Сбой сбора — `503` без деталей.
- Формат: JSON по умолчанию; Prometheus — `?format=prometheus` или
  `Accept: text/plain` (`text/plain; version=0.0.4`).
- Снимок кэшируется на `METRICS_TTL_MS` (5 с): частый scrape не бьёт в БД
  чаще TTL, как и `/api/ready`.

Источники и имена (`uyut_*`, стабильны для алертов T-05):

| Метрика | Источник | Переживает рестарт |
|---|---|---|
| `uyut_metrics_db_ok` | `SELECT 1` | — |
| `uyut_outbox_pending/failed/sent/dead/due/exhausted/total`, `uyut_outbox_oldest_pending_age_seconds`, `uyut_outbox_max_attempts` | `getOutboxQueueStats` (БД) | да |
| `uyut_outbox_error_events{code}` | `last_error` событий `failed/dead` (БД); код вне allowlist → `unknown` | да |
| `uyut_outbox_write_errors_total{code}`, `uyut_audit_write_errors_total{code}`, `uyut_request_write_errors_total{code}` | кумулятивные счётчики процесса (`getOutboxWriteErrors`, `getAuditWriteErrors`, `getRequestWriteErrors`) | нет |
| `uyut_outbox_worker_errors_total{code}` | `getOutboxWorkerErrors` процесса API; ошибки worker'а видны в `uyut_outbox_error_events` и `worker:stats` | нет |
| `uyut_audit_events` | `getAuditStats` (БД, TD-015) | да |
| `uyut_requests_by_status{status}`, `uyut_requests_total`, `uyut_requests_duplicates`, `uyut_requests_untriaged`, `uyut_requests_oldest_untriaged_age_seconds` | `getRequestQueueStats` (БД, US-02/T-06) | да |
| `uyut_worker_heartbeat_age_seconds` | `worker_heartbeats` (БД); нет метрики — heartbeat не писали | да |
| `uyut_process_uptime_seconds`, `uyut_process_resident_memory_bytes`, `uyut_process_heap_used_bytes` | процесс API | нет |
| `uyut_disk_total_bytes/free_bytes/available_bytes` | `fs.statfs` по `METRICS_DISK_PATH` (в контейнере overlay отражает диск хоста) | — |
| `uyut_backup_last_*` | `last-status.json`/`last-success.epoch` из `METRICS_BACKUP_DIR`; в контейнере prod секция отсутствует (каталог бэкапов `700 root`, процесс `node`) — на хосте те же числа даёт `backup.prom` (US-23/T-01) | да |
| `uyut_http_health_requests_total`, `uyut_http_ready_requests_total`, `uyut_http_ready_last_duration_milliseconds`, `uyut_http_5xx_total`, `uyut_http_active_requests`, `uyut_app_draining`, `uyut_max_queue_depth` | `handler.stats` и клиент MAX | нет |

Правила:

- ПДн нет: метки — только технические коды (allowlist outbox либо формат
  `DB_UNAVAILABLE`/`PG_XXXXX` для ошибок БД), статусы и счётчики. Испорченный
  `last_error` сводится к `unknown` (проверено тестом).
- БД недоступна — endpoint отвечает `200` с `uyut_metrics_db_ok 0`: метрики
  процесса и диска живут, алерт «БД лежит» строится по этому флагу.
- Ошибки доставки MAX по кодам видны из БД (`uyut_outbox_error_events`),
  поэтому рестарт API/worker'а их не обнуляет.
- Счётчики процесса (`*_total` частоты, 5xx, ошибки записи) кумулятивны с
  момента старта и обнуляются при рестарте — стандартное поведение
  Prometheus-counter; важные для алертов состояния берутся из БД.

Проверки: `packages/core/test/unit/metrics.test.js` (сбор с заглушками,
нормализация кодов, рендер, бэкап/диск), `packages/core/test/metrics.test.js`
(живая БД: сбой/восстановление worker'а, испорченный `last_error`, ПДн),
`apps/api/test/metrics.test.js` (закрытость, auth, форматы, 405/503, счётчик
5xx, конфиг), `apps/api/test/integration/metrics-db.test.js` (HTTP + БД,
недоступная БД без строки подключения).

### Алерты (US-23/T-05)

Контур алертов — `deploy/alerts.sh`, cron на хосте VDS каждые 5 минут
(не процесс приложения). Полная документация:
[`alerts-runbook.md`](alerts-runbook.md) (коды, пороги, каналы, установка,
план при отказе VDS).

- Сигналы: `/api/metrics` (внутренний scrape с `METRICS_TOKEN`),
  `backup.prom`/`restore.prom` на хосте (TD-035), `df`. Коды R1:
  `app_unavailable`, `db_unavailable`, `worker_stopped`, `outbox_lag`,
  `outbox_dead`, `max_auth`, `disk_full`, `backup_failed`, `backup_old`,
  `restore_failed`, `restore_old`, `audit_write_errors`.
- Контракт доставки в MAX — событие `alert.raised` в outbox
  (`dedupe_key = alert.raised:<код>:<epoch отправки>`); доставляет worker
  адаптером US-05/T-04. Если БД/worker недоступны или enqueue не удался —
  прямой MAX Bot API с хоста. Telegram разработчика — всегда напрямую.
- Текст — единый каталог `ALERT_TEXTS` в `packages/max/src/message.js`:
  `renderAlertRaised` (код, уровень, что сломано, что проверить, runbook)
  и `renderAlertResolved` (восстановление). Cron-скрипт рендерит тем же
  кодом через node в контейнере app; app недоступен — сокращённый текст.
  Неизвестный код — общий безопасный текст; значения экранируются.
- Анти-шум: состояние per-code в `ALERT_STATE_DIR`, cooldown
  `ALERT_COOLDOWN_SEC` (6 ч), повтор только при сохраняющейся проблеме,
  «✅ Восстановлено» при снятии; недоступный источник сигнала не снимает
  чужие firing-состояния.
- Метрики контура — `ALERT_STATE_DIR/alerts.prom`: доставленные/подавленные/
  ошибки по каналам, firing, свежесть scrape. ПДн и секретов нет; токены
  передаются через stdin (curl `--config -`, scrape), не в argv. Прямые
  отправки в MAX с хоста используют CA-бандл (системные CA +
  `certs/russian_trusted.pem`, CA Минцифры — как `NODE_EXTRA_CA_CERTS`
  у app/worker); без него TLS к `platform-api2.max.ru` не проходит.
- Публичный `/api/ready` ограничен `limit_req` на nginx (TD-033): контур
  алертов внутренний, снаружи endpoint мониторингом не используется.

Проверки: `deploy/test/alerts.test.js` (`npm run test:alerts`: пороги,
дедупликация, cooldown, восстановление, каналы и fallback, секреты не в
argv/логах, конфигурация, flock, SQL enqueue на реальном PostgreSQL),
`packages/max/test/message.test.js` (каталог текстов, экранирование, ПДн).

## Конфигурация

Конфигурация — только env; образец — `.env.example`. Секреты
`MAX_BOT_TOKEN`/`MAX_CHAT_ID` хранятся в `.env` (права 600) или в
`EnvironmentFile` и **не коммитятся**.

| Переменная | По умолчанию | Допустимо | Смысл |
|---|---|---|---|
| `PORT` | `3000` | 1–65535 | Порт Node |
| `HOST` | `127.0.0.1` | — | Bind; в Docker `0.0.0.0` |
| `SITE_ORIGIN` | — | URL | Разрешённый Origin; в production обязателен `https` |
| `PUBLIC_DIR` | `process.cwd()` (локально задаётся `apps/web`) | — | Корень статики |
| `APP_DATABASE_URL` | — | postgres URL | Рабочая БД ролью `uyut_app` для API/worker; в production обязательна при настроенной БД; опечатка падает на старте (TD-023) |
| `DATABASE_URL` | — | postgres URL | Рабочая БД владельцем: миграции и тесты (не для API/worker); в контейнерах app/worker указывает на `uyut_app` для отката |
| `READY_HEARTBEAT_MAX_AGE_MS` | `90000` | 0–3600000 | Порог свежести heartbeat worker в `/api/ready`; 0 — проверка отключена |
| `READY_OUTBOX_MAX_PENDING` | `1000` | 1–1000000 | Порог переполнения очереди в `/api/ready` |
| `READY_OUTBOX_MAX_LAG_SEC` | `900` | 1–86400 | Порог lag старейшего неотправленного события |
| `METRICS_TOKEN` | — | ≥ 16 символов без пробелов | Токен `/api/metrics`; не задан — маршрут закрыт (`404`) |
| `METRICS_TTL_MS` | `5000` | 0–60000 | Кэш снимка метрик |
| `METRICS_DISK_PATH` | `PUBLIC_DIR` | путь | ФС для метрик диска |
| `METRICS_BACKUP_DIR` | `BACKUP_DIR` или пусто | путь | Каталог статусов бэкапа; в контейнере prod не монтируется |
| `NODE_ENV` | `development` | — | `production` включает строгий Origin |
| `MAX_BOT_TOKEN` | — | непустой, без `\r`/`\n` | Токен бота |
| `MAX_CHAT_ID` | — | int64 строкой | ID канала/чата |
| `MAX_MIN_INTERVAL_MS` | `600` | ≥ 600 | Интервал между отправками |
| `MAX_QUEUE_LIMIT` | `20` | 1–100 | Максимум ожидающих событий |
| `MAX_QUEUE_WAIT_MS` | `10000` | 1000–15000 | Дедлайн ожидания в очереди |
| `MAX_REQUEST_TIMEOUT_MS` | `10000` | 1000–20000 | Таймаут запроса к MAX |
| `TRUST_PROXY` | `0` | `1` | Доверять `X-Forwarded-For`; только за nginx |
| `RATE_LIMIT_MAX` | `20` | 1–100 | Заявок на IP за окно |
| `RATE_LIMIT_WINDOW_MS` | `600000` | 60000–3600000 | Окно лимита |

Дополнительно:

- `MAX_QUEUE_WAIT_MS + MAX_REQUEST_TIMEOUT_MS` должны быть меньше 25 000 мс:
  клиентский таймаут — 25 с.
- `MAX_CHAT_ID` не приводится к `Number` — int64 теряет точность. Нечисловой ID
  считается ненастроенным каналом (`maxConfigured: false`); выход за int64 —
  ошибка старта.
- `maxConfigured = Boolean(MAX_BOT_TOKEN && MAX_CHAT_ID)`. Если false, API
  стартует и принимает заявки в БД; worker завершится на старте и не доставит
  события, пока MAX не настроен.
- `SITE_ORIGIN` сохраняется как `url.origin` — без пути и trailing slash.
- В `.env.example` стоит `TRUST_PROXY=1`, потому что production работает за
  nginx. При прямом запуске Node без прокси оставить `0`, иначе клиент сможет
  подделать `X-Forwarded-For` и обойти rate limit.
- Без переменных из `.env` локальный запуск возможен, но заявки не
  принимаются (`503` без `APP_DATABASE_URL`), а без MAX worker не доставит
  накопленные события.

## Сертификат Минцифры

`platform-api2.max.ru` подписан Russian Trusted Root CA / Sub CA, которых нет
в Node по умолчанию. Без CA запросы к MAX падают на TLS.

1. Скачать root и sub CA с `gu-st.ru` (linux, Russian Trusted Root/Sub CA).
2. Если файлы DER — конвертировать:

   ```bash
   openssl x509 -inform DER -in root.cer -out root.pem
   openssl x509 -inform DER -in sub.cer -out sub.pem
   ```

3. Собрать один PEM:

   ```bash
   cat root.pem sub.pem > /etc/uyut/certs/russian_trusted.pem
   chmod 644 /etc/uyut/certs/russian_trusted.pem
   ```

4. Задать `NODE_EXTRA_CA_CERTS=/etc/uyut/certs/russian_trusted.pem`. В Docker
   CA монтируется в контейнер, путь задаётся compose'ом
   (`/certs/russian_trusted.pem`).
5. Проверить:

   ```bash
   openssl s_client -connect platform-api2.max.ru:443 \
     -servername platform-api2.max.ru \
     -CAfile /etc/uyut/certs/russian_trusted.pem -verify_return_error </dev/null
   ```

Никогда не выставлять `NODE_TLS_REJECT_UNAUTHORIZED=0`. Локально bundle лежит
в `certs/russian_trusted.pem` (в git не попадает), путь прописан в `.env`.
Node читает `NODE_EXTRA_CA_CERTS` при старте, раньше `--env-file`, поэтому
npm-скрипты загружают `.env` через shell (`set -a; . ./.env`), а не через
`--env-file`.

## Команды MAX

Нужен `.env` с токеном и CA.

```bash
npm run max:chat-id      # печатает chat_id события bot_added
npm run max:check        # профиль бота + админка канала
npm run max:send-test    # «Проверка связи УЮТ» в канал
```

- `max:chat-id` запускать **до** добавления бота в канал: команда ждёт
  `bot_added` через long polling. API не даёт список чатов. Для канала
  руководителя использовать `is_channel: true`; ID прописать в `MAX_CHAT_ID`.
  Если уже настроен webhook, long polling недоступен — удалить подписку или
  использовать webhook. Если бот уже добавлен и событие не пришло — удалить
  бота из канала и добавить заново администратором.
- `max:check` проверяет `GET /me` и `GET /chats/{id}/members/me`:
  `is_admin` и право `write` (в старом API — `post_edit_delete_message`).
  Без `MAX_CHAT_ID` проверяется только профиль. Токен не печатается.
- `max:send-test` отправляет фиксированный текст без PII. Можно указать
  другой канал: `node apps/api/max-cli.js send-test --chat-id <id>`.
- Ошибки: `401` — токен отозван/неверен; `403` — бот не администратор;
  `404` — неверный `MAX_CHAT_ID`. Бот должен быть администратором канала с
  правом публикации, канал — приватным.

## Тесты

```bash
npm test            # node:test: api, core/unit, max; БД не нужна
TEST_DATABASE_URL=postgres://uyut:change-me@127.0.0.1:5432/uyut_test npm run test:db
TZ=UTC npm test     # проверка независимости дат от TZ
```

`npm test` не требует БД. `npm run test:db` не читает `.env`: нужен явно
переданный `TEST_DATABASE_URL`, имя БД должно
оканчиваться на `test`, `test_tNN` или `test_audit` — отдельная БД
задачи/аудита (например, `uyut_test`, `uyut_test_t04`,
`uyut_test_audit`). Тестовый helper дополнительно отказывается
работать, если строка совпадает с `DATABASE_URL`.

`npm run test:db` покрывает миграции с нуля, advisory lock, checksum, порядок
версий, откат транзакции, недоступную БД и границу прав роли `uyut_app`
(`packages/core/test/db-roles.test.js`): DDL/триггеры/UPDATE аудита запрещены,
заявка/outbox/retention под ролью приложения работают.

Оба прогона выполняет CI (`.github/workflows/ci.yml`) на push в `main` и pull
request: сервис `postgres:16-alpine`, отдельная БД `uyut_test`, `TZ=UTC`.

Покрыто: конфиг и int64, статика/deny-list/кэш, Origin/тело/rate limit,
валидация (границы, даты, чужие поля, honeypot), текст события, MAX-клиент
(коды, таймаут, очередь, `close`), CLI и health, аудит
(append-only, whitelist, маскирование контактов, `input_hash`,
метрики), создание заявки и переходы статусов (матрица, версия,
история, маскирование причины), outbox (каталог событий, транзакция,
дедупликация, отсутствие ПДн, метрики), метрики и `/api/metrics`
(закрытость, токен, форматы, сбой/восстановление, отсутствие ПДн).
HTTP-тесты не используют реальный MAX, не читают `.env`; время и rate limit
подменяются через `now`/`rateLimiter`.
