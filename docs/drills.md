# Учения R1 (US-23/T-06)

Процедуры и журнал учений отказов: деплой и откат предсказуемы, worker не
теряет outbox при рестарте, слабые места найдены и зафиксированы. Полный
набор сбоев (webhook, LLM/ASR, мультирегион) — в R2+.

Учения R1 выполняются **локально** (изолированный стенд Docker и тестовая
БД), не на прод-VDS: реальные заявки и канал MAX не затрагиваются, внешних
отправок нет. Повторять перед каждым релизом, меняющим миграции, worker или
процедуру деплоя, и после инцидентов.

## Автоматические проверки (каждый прогон CI)

| Сценарий | Где | Что доказывает |
|---|---|---|
| Миграции только аддитивные | `packages/core/test/migrations-compat.test.js` | Статический guard: нет DROP/RENAME/смены типов/удаления данных; старый образ обязан работать с новой схемой |
| Старый код на новой схеме | `migrations-compat.test.js` | Данные «до релиза» целы; создание заявок, переходы, outbox и readiness старого образа работают после аддитивной миграции |
| Миграция упала посередине | `packages/core/test/migrations.test.js` | Транзакция миграции откатывается целиком; запись в `schema_migrations` не остаётся; параллельные runner ждут advisory lock |
| Graceful shutdown API | `apps/api/test/integration/shutdown-db.test.js` | Реальный процесс: SIGTERM посреди запроса — активный запрос завершается (200), выход 0, новые соединения не принимаются, в логах нет ПДн |
| Graceful shutdown worker | `packages/core/test/outbox-worker.test.js` | `stop()` дожидается текущую пачку; взятая аренда не теряется — событие вернётся после `OUTBOX_LEASE_MS` (60 с), если процесс убит |
| Два worker'а | `outbox-worker.test.js` («учение: два живых worker'а…») | 30 событий, два живых цикла: SKIP LOCKED + аренда — каждое событие доставлено ровно once, dead 0 |
| Сбитые часы | `outbox-worker.test.js` («учение: часы worker'а впереди…») | Часы B на 120 с впереди → ранняя аренда и повторный deliver (at-least-once); устаревшая запись состояния отбивается fencing по `claim_seq`. Дедупликация доставки — только в памяти одного процесса (TD-020): между разными процессами дубль дойдёт до MAX |
| MAX 401/403 | `outbox-worker.test.js` + `deploy/test/alerts.test.js` | 401/403 → сразу dead с `http_401`/`http_403`; алерт `max_auth` по кодам outbox |
| Диск заполнен | `deploy/test/backup.test.js` (сценарий 13b, `ulimit -f`) | Запись дампа обрывается: код ≠ 0, `error=dump`, partial удалён, `backup.prom success=0`, время последнего успеха не сброшено — алерт видит staleness |
| Бэкап повреждён | `deploy/test/restore.test.js` | `sha_mismatch`, неверный ключ, старый бэкап: ненулевой код, `status: failed`, временная БД и расшифрованный дамп удалены |

Запуск: `npm test`, `npm run test:db`, `npm run test:backup`,
`npm run test:restore`, `npm run test:alerts` (см. `docs/deploy.md`).

## Ручное учение: rollback по тегу образа

Проверка «деплой новой версии не ломает старые данные; откат возвращает
сервис» на реальных образах. Стенд — изолированный compose-проект только
`db + app`: worker сознательно не запускается (MAX не настроен, внешних
отправок нет), проверка свежести worker отключена
`READY_HEARTBEAT_MAX_AGE_MS=0`.

Подготовка (один раз на учение):

```bash
mkdir -p /tmp/uyut-drill && cd /tmp/uyut-drill
# compose.yml: db (postgres:16-alpine, POSTGRES_PASSWORD из .env) + app
# (uyut-app:${IMAGE_TAG}, порт 127.0.0.1:8899:3000, NODE_ENV=development,
# APP_DATABASE_URL и DATABASE_URL на роль uyut_app, READY_HEARTBEAT_MAX_AGE_MS=0)
# + migrate (владельческий DATABASE_URL, профиль tools).
umask 077; printf 'POSTGRES_PASSWORD=%s\nPOSTGRES_APP_PASSWORD=%s\nIMAGE_TAG=<новый sha>\n' \
  "$(openssl rand -hex 16)" "$(openssl rand -hex 16)" > .env
# каталог migrations-additive: копия packages/core/migrations + аддитивная
# следующая миграция (например, ALTER TABLE requests ADD COLUMN compat_drill text)
# каталог migrations-broken: то же + ещё одна (CREATE TABLE ...; SELECT 1/0;)
docker build -t uyut-app:<старый sha> <каталог старого коммита>   # git archive <sha> | tar -x
docker build -t uyut-app:<новый sha> .
```

Шаги и критерии:

1. `docker compose up -d --wait db`; миграции новым образом:
   `docker compose --profile tools run --rm --no-deps migrate`;
   `docker compose up -d --wait app`.
2. Заявка через форму (`POST /api/feedback`, дата в будущем) → `200`;
   строка в `requests` есть.
3. Аддитивная миграция поверх данных:
   `docker compose --profile tools run --rm --no-deps -v $PWD/migrations-additive:/app/packages/core/migrations:ro migrate`
   → применена только новая.
4. **Откат**: `IMAGE_TAG=<старый sha> docker compose up -d --no-deps --wait app`.
   Критерии: app healthy; `/api/health` ok; `/api/ready` ok — блок
   `migrations` ok при `applied` больше ожидаемой версии старого образа
   (схема новее образа — не сбой); статика `200`; новая заявка → `200`;
   старые строки не повреждены, новая колонка пуста.
5. **Упавшая миграция**: тот же запуск `migrate` с `migrations-broken` → код 1,
   `schema_migrations` на прежней версии, таблицы из упавшей миграции нет,
   форма продолжает принимать заявки.
6. **Roll-forward**: `IMAGE_TAG=<новый sha> docker compose up -d --no-deps --wait app`
   → healthy, данные на месте.
7. Убрать стенд: `docker compose down -v --remove-orphans`. Образы
   `uyut-app:<sha>` — точки отката, не удалять.

Прод-откат выполняется по `docs/deploy.md` (раздел «Обновление production»,
пункт 6): схема вниз не откатывается, миграции аддитивные.

## Журнал учений

### 2026-12-06 — R1, локальный стенд (US-23/T-06)

Окружение: Docker 29.9.2, `postgres:16-alpine`, `node:22-alpine`, тестовая
БД `uyut_test` на `127.0.0.1:5433`. Прод-VDS не затронут.

| Учение | Результат |
|---|---|
| Rollback по тегу образа | **ok**. Образ `uyut-app:9750585` (знает 8 миграций) на схеме v9 (аддитивная compat-миграция поверх данных): healthy, health/ready ok (`migrations.applied=9`), статика 200, новая заявка 200; 2 старые заявки целы, `compat_drill` пуст. Roll-forward на новый образ: healthy, 3 заявки на месте |
| Миграция упала посередине | **ok**. CLI со сломанной compat-миграцией (`SELECT 1/0`): код 1, «не применена: division by zero»; `schema_migrations` max=9, таблицы `drill_broken_probe` нет; заявка через API → 200 |
| Диск заполнен | **ok** (автоматически, `test:backup` 13b): код ≠ 0, `error=dump`, partial удалён, `success=0`, `last-success.epoch` не сброшен |
| Бэкап повреждён | **ok** (автоматически, `test:restore`): `sha_mismatch`/неверный ключ/старый бэкап → `failed`, временная БД удалена |
| MAX 401/403 | **ok** (автоматически): 401 → dead `http_401`, 403 → dead `http_403`; алерт `max_auth` (`test:alerts`). Реальных отправок в MAX не было |
| Два worker'а | **ok** (автоматически): 30 событий, каждое доставлено ровно один раз, dead 0 |
| Сбитые часы | **ok с оговоркой** (автоматически): ранняя аренда и повторный deliver подтверждены (TD-018); fencing не даёт перезаписать состояние в БД. Дедупликация доставки живёт только в памяти одного процесса адаптера (TD-020) — при рассинхроне часов **разных** worker-процессов дубль сообщения дойдёт до MAX. Поэтому один worker на хост + NTP — обязательное условие R1 |
| Graceful shutdown | **ok** (автоматически): API — SIGTERM посреди запроса, активный запрос 200, выход 0, без ПДн в логах; worker — stop дожидается пачку, аренда возвращает событие после lease |

Прогоны: `npm test` — 252 pass; `npm run test:db` — 287 pass;
`test:backup`, `test:restore`, `test:alerts` — зелёные.

Выводы и ограничения:

- Слабых мест, блокирующих R1, не найдено. Подтверждённые риски уже учтены:
  TD-018 (аренда по часам приложения), TD-020 (дедупликация в памяти),
  TD-034 (бэкапы на том же диске).
- При реальном ENOSPC запись `last-status.json`/`backup.prom` тоже может не
  удаться — независимый сигнал алертов: проверка диска `df` в `alerts.sh`
  (сценарий покрыт `test:alerts`).
- Статический guard аддитивности разбирает SQL регулярными выражениями:
  динамический SQL внутри тел функций (`EXECUTE`) он не видит — ограничение
  зафиксировано в TECH-DEBT.
- Учения на самом VDS (реальный ENOSPC, отказ диска) в R1 не выполнялись:
  риск для прода неоправдан; сценарии проверены на изолированном стенде.
