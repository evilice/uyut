-- Полный слой аудита (US-05/T-01).
--
-- 0002 создал минимальное append-only хранилище: актор, источник, действие,
-- сущность и снимки before/after. Здесь добавляются канал действия, контекст,
-- хеш ввода и подтверждающий администратор. Колонки nullable: строки,
-- записанные предыдущей версией приложения, остаются валидными, а старый код
-- продолжает вставлять аудит без новых полей.
--
-- Append-only триггеры и права из 0002 не меняются: новые колонки наследуют
-- запрет UPDATE/DELETE/TRUNCATE и отсутствие прав у PUBLIC.

ALTER TABLE audit_events
  ADD COLUMN channel text,
  ADD COLUMN context jsonb,
  ADD COLUMN input_hash text,
  ADD COLUMN confirmed_by text;

-- Канал — транспорт, по которому пришло действие: мини-приложение, кнопка
-- MAX, текст MAX, сайт, система. Свободный текст здесь недопустим.
ALTER TABLE audit_events
  ADD CONSTRAINT audit_events_channel_valid
  CHECK (channel IS NULL OR channel IN ('admin_ui', 'max', 'max_text', 'site', 'system', 'ai'));

-- Контекст — только структурированные технические коды. Свободный текст и
-- ПДн отсекает appendAudit до вставки; проверка объекта страхует прямые INSERT.
ALTER TABLE audit_events
  ADD CONSTRAINT audit_events_context_object
  CHECK (context IS NULL OR jsonb_typeof(context) = 'object');

-- input_hash — sha256 сырого ввода AI/текста в нижнем регистре hex.
ALTER TABLE audit_events
  ADD CONSTRAINT audit_events_input_hash_format
  CHECK (input_hash IS NULL OR input_hash ~ '^[a-f0-9]{64}$');

-- AI и текстовые команды не пишутся без хеша ввода: сырой текст с ПДн хранить
-- нельзя, а событие без хеша нельзя сопоставить с вводом. NOT VALID сохраняет
-- совместимость с legacy-строками, но проверяет все новые вставки.
ALTER TABLE audit_events
  ADD CONSTRAINT audit_events_ai_requires_input_hash
  CHECK (source NOT IN ('ai', 'max_text') OR input_hash IS NOT NULL) NOT VALID;

ALTER TABLE audit_events
  ADD CONSTRAINT audit_events_confirmed_by_not_blank
  CHECK (confirmed_by IS NULL OR btrim(confirmed_by) <> '');

-- Индексы по времени, актору, сущности и источнику уже созданы в 0002.
-- Канал входит в фильтры только вместе с источником, поэтому отдельный индекс
-- сейчас не нужен: его добавит задача чтения аудита, если появится запрос.
