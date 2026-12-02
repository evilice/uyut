# US-01 / T-02. Схема ресурсов, услуг, часов, блокировок и настроек

Статус: `ready`  
Зависит от: T-01  
Блокирует: T-03…T-06, US-02/T-01, US-03.

## Цель

Зафиксировать в БД всё, что определяет доступность и правила записи, включая
версионирование настроек и минимальное append-only хранилище аудита.

## Объём

- Включить `btree_gist` (понадобится для броней) и создать таблицы:
  `resources`, `services`, `service_resources`, `working_hours`,
  `calendar_blocks`, `settings`, `settings_versions`, `audit_events`.
- `resources`: стабильный UUID, `name`, `active`, `created_at`, `updated_at`.
- `services`: UUID, стабильный `slug`, `title`, `kind`
  (`workshop`/`event`/`offsite`), `duration_min`, `capacity_min`,
  `capacity_max`, `buffer_before_min`, `buffer_after_min`, `price`,
  `requires_address`, `active`, `archived_at`, `version`.
- `service_resources`: связь услуги и ресурса, уникальная пара.
- `working_hours`: ресурс, день недели, `opens_at`/`closes_at` (`time`),
  `active`; пересечение окон проверяется сервисом, а не только UI.
- `calendar_blocks`: ресурс, `starts_at`/`ends_at`, вид
  (`day_off`/`vacation`/`repair`/`sanitary`/`personal`), заметка, автор.
- `settings`: ключ, JSONB-значение, `version`, кто и когда изменил.
  `settings_versions` хранит предыдущее значение для истории.
- `audit_events`: актор, источник, действие, сущность, до/после, время;
  минимальный helper `appendAudit` в той же транзакции. Полная политика
  маскирования и API — в US-05.
- Ограничения: положительная длительность, `capacity_max >= capacity_min >= 1`,
  неотрицательные буферы, `ends_at > starts_at`, `closes_at > opens_at`.
- Индексы по активным услугам, блокировкам по интервалу и внешним ключам.

## Результат

- Схема не допускает услугу без ресурса и отрицательные правила.
- Удаление ресурса/услуги с историей не каскадит брони и заявки; используется
  архивация.
- `audit_events` нельзя обновить или удалить обычным приложением.

## Проверки

- integration: все check- и unique-ограничения срабатывают.
- integration: `appendAudit` пишет в той же транзакции; rollback убирает запись.
- integration: попытка update/delete `audit_events` отклоняется trigger'ом.
- unit: маппинг строк БД в доменные объекты не теряет версию и флаги.

## Контракты

- ID ресурсов и услуг — UUID; `services.slug` не меняется при переименовании.
- Время работы хранится как локальное `time` для дня недели; конкретные
  интервалы броней — `timestamptz` UTC.

## Безопасность

- Правила не содержат ПДн.
- `audit_events` доступен только приложению; публичных прав на таблицу нет.
