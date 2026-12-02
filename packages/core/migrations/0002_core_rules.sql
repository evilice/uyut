-- Ресурсы, услуги, рабочие часы, блокировки, настройки и аудит (US-01/T-02).
--
-- Время работы хранится локальными time по дню недели (1 = понедельник),
-- конкретные интервалы блокировок и аудита — timestamptz в UTC.
-- Броней и заявок здесь ещё нет: ссылки на них появятся в US-02/US-04.

-- Нужен для GiST-индекса блокировок и будущего EXCLUDE-ограничения броней.
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- updated_at меняется только при реальном UPDATE, а не при вставке.
CREATE FUNCTION touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE TABLE resources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT resources_name_not_blank CHECK (btrim(name) <> '')
);

CREATE TRIGGER resources_touch_updated_at
BEFORE UPDATE ON resources
FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE services (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL,
  title text NOT NULL,
  kind text NOT NULL,
  duration_min integer NOT NULL,
  capacity_min integer NOT NULL DEFAULT 1,
  capacity_max integer NOT NULL,
  buffer_before_min integer NOT NULL DEFAULT 0,
  buffer_after_min integer NOT NULL DEFAULT 0,
  price numeric(12, 2) NOT NULL DEFAULT 0,
  requires_address boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  archived_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT services_slug_format CHECK (slug ~ '^[a-z0-9][a-z0-9-]*$'),
  CONSTRAINT services_title_not_blank CHECK (btrim(title) <> ''),
  CONSTRAINT services_kind_valid CHECK (kind IN ('workshop', 'event', 'offsite')),
  CONSTRAINT services_duration_positive CHECK (duration_min > 0),
  CONSTRAINT services_capacity_valid CHECK (capacity_min >= 1 AND capacity_max >= capacity_min),
  CONSTRAINT services_buffers_nonnegative CHECK (buffer_before_min >= 0 AND buffer_after_min >= 0),
  CONSTRAINT services_price_nonnegative CHECK (price >= 0),
  CONSTRAINT services_version_positive CHECK (version >= 1),
  CONSTRAINT services_archived_inactive CHECK (archived_at IS NULL OR active = false),
  CONSTRAINT services_slug_unique UNIQUE (slug)
);

CREATE TRIGGER services_touch_updated_at
BEFORE UPDATE ON services
FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Активные услуги — основной фильтр форм и расчёта доступности.
CREATE INDEX services_active_idx ON services (kind, title) WHERE active;

CREATE TABLE service_resources (
  service_id uuid NOT NULL REFERENCES services (id) ON DELETE RESTRICT,
  resource_id uuid NOT NULL REFERENCES resources (id) ON DELETE RESTRICT,
  PRIMARY KEY (service_id, resource_id)
);

-- TRUNCATE не проходит через row-триггеры и оставил бы все услуги без
-- ресурсов. Приложение не имеет законного сценария очищать связь целиком:
-- сброс тестовой схемы идёт через DROP SCHEMA.
CREATE FUNCTION reject_service_resources_truncate() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'service_resources: TRUNCATE запрещён, услуга не может остаться без ресурса'
    USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER service_resources_no_truncate
BEFORE TRUNCATE ON service_resources
FOR EACH STATEMENT EXECUTE FUNCTION reject_service_resources_truncate();

CREATE INDEX service_resources_resource_idx ON service_resources (resource_id);

-- Услуга обязана иметь хотя бы один ресурс. Проверка отложенная: услуга и
-- связи создаются в одной транзакции, а к COMMIT пара уже существует.
CREATE FUNCTION assert_service_has_resource() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  targets uuid[];
  target uuid;
BEGIN
  IF TG_TABLE_NAME = 'services' THEN
    targets := ARRAY[NEW.id];
  ELSIF TG_OP = 'DELETE' THEN
    targets := ARRAY[OLD.service_id];
  ELSIF TG_OP = 'UPDATE' THEN
    -- Перенос связи может осиротить и старую, и новую услугу.
    targets := ARRAY[OLD.service_id, NEW.service_id];
  ELSE
    targets := ARRAY[NEW.service_id];
  END IF;

  FOREACH target IN ARRAY targets LOOP
    IF EXISTS (SELECT 1 FROM services WHERE id = target)
       AND NOT EXISTS (SELECT 1 FROM service_resources WHERE service_id = target) THEN
      RAISE EXCEPTION 'Услуга % должна быть связана хотя бы с одним ресурсом', target
        USING ERRCODE = '23514',
              CONSTRAINT = 'services_resource_required';
    END IF;
  END LOOP;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER services_resource_required
AFTER INSERT ON services
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION assert_service_has_resource();

CREATE CONSTRAINT TRIGGER service_resources_resource_required
AFTER INSERT OR UPDATE OR DELETE ON service_resources
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION assert_service_has_resource();

CREATE TABLE working_hours (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id uuid NOT NULL REFERENCES resources (id) ON DELETE RESTRICT,
  day_of_week smallint NOT NULL,
  opens_at time NOT NULL,
  closes_at time NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT working_hours_day_range CHECK (day_of_week BETWEEN 1 AND 7),
  CONSTRAINT working_hours_window_order CHECK (closes_at > opens_at),
  CONSTRAINT working_hours_window_unique UNIQUE (resource_id, day_of_week, opens_at)
);

-- Уникальный индекс начинается с resource_id, поэтому покрывает и запросы
-- доступности, и проверку внешнего ключа при удалении ресурса.

CREATE TRIGGER working_hours_touch_updated_at
BEFORE UPDATE ON working_hours
FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE calendar_blocks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id uuid NOT NULL REFERENCES resources (id) ON DELETE RESTRICT,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  kind text NOT NULL,
  note text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT calendar_blocks_kind_valid
    CHECK (kind IN ('day_off', 'vacation', 'repair', 'sanitary', 'personal')),
  CONSTRAINT calendar_blocks_interval_order CHECK (ends_at > starts_at),
  CONSTRAINT calendar_blocks_created_by_not_blank CHECK (btrim(created_by) <> '')
);

-- Пересечения блокировок с бронями ищутся по интервалу ресурса.
CREATE INDEX calendar_blocks_interval_idx
  ON calendar_blocks USING gist (resource_id, tstzrange(starts_at, ends_at, '[)'));

CREATE TABLE settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT settings_key_format CHECK (key ~ '^[a-z][a-z0-9_.-]*$'),
  CONSTRAINT settings_version_positive CHECK (version >= 1),
  CONSTRAINT settings_updated_by_not_blank CHECK (btrim(updated_by) <> '')
);

-- Предыдущее значение настройки: ключ + версия, которую оно имело.
CREATE TABLE settings_versions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  key text NOT NULL REFERENCES settings (key) ON DELETE RESTRICT,
  value jsonb NOT NULL,
  version integer NOT NULL,
  changed_by text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT settings_versions_version_positive CHECK (version >= 1),
  CONSTRAINT settings_versions_changed_by_not_blank CHECK (btrim(changed_by) <> ''),
  CONSTRAINT settings_versions_unique UNIQUE (key, version)
);

CREATE INDEX settings_versions_key_idx ON settings_versions (key, changed_at DESC);

-- Архивация старого значения и монотонный version выполняются в БД, чтобы
-- сервис не мог изменить настройку без истории или откатить версию.
CREATE FUNCTION archive_setting_version() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.version <= OLD.version THEN
    RAISE EXCEPTION 'settings.version должен возрастать: % → %', OLD.version, NEW.version
      USING ERRCODE = '23514',
            CONSTRAINT = 'settings_version_must_grow';
  END IF;

  INSERT INTO settings_versions (key, value, version, changed_by, changed_at)
  VALUES (OLD.key, OLD.value, OLD.version, OLD.updated_by, OLD.updated_at);

  -- История фиксирует время предыдущей версии, а сама настройка — время
  -- текущего изменения.
  NEW.updated_at := now();

  RETURN NEW;
END;
$$;

CREATE TRIGGER settings_archive_version
BEFORE UPDATE ON settings
FOR EACH ROW EXECUTE FUNCTION archive_setting_version();

-- Минимальное append-only хранилище аудита. Маскирование, канал и контекст
-- добавляет US-05/T-01; здесь важны обязательные поля и запрет правки.
CREATE TABLE audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor text NOT NULL,
  source text NOT NULL,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  "before" jsonb,
  "after" jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT audit_events_actor_not_blank CHECK (btrim(actor) <> ''),
  CONSTRAINT audit_events_source_valid
    CHECK (source IN ('admin_ui', 'max_callback', 'max_text', 'system', 'ai')),
  CONSTRAINT audit_events_action_not_blank CHECK (btrim(action) <> ''),
  CONSTRAINT audit_events_entity_type_not_blank CHECK (btrim(entity_type) <> '')
);

CREATE INDEX audit_events_created_at_idx ON audit_events (created_at DESC);
CREATE INDEX audit_events_actor_idx ON audit_events (actor, created_at DESC);
CREATE INDEX audit_events_entity_idx ON audit_events (entity_type, entity_id, created_at DESC);
CREATE INDEX audit_events_source_idx ON audit_events (source, created_at DESC);

-- Приложение не может переписать историю. Retention (US-24) выполняет
-- отдельная операция с явным основанием, а не обычный UPDATE/DELETE.
CREATE FUNCTION reject_audit_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_events append-only: % запрещён', TG_OP
    USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER audit_events_append_only
BEFORE UPDATE OR DELETE ON audit_events
FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();

CREATE TRIGGER audit_events_no_truncate
BEFORE TRUNCATE ON audit_events
FOR EACH STATEMENT EXECUTE FUNCTION reject_audit_mutation();

-- Публичных прав на аудит нет; доступ остаётся только у роли приложения.
REVOKE ALL ON TABLE audit_events FROM PUBLIC;
REVOKE ALL ON SEQUENCE audit_events_id_seq FROM PUBLIC;
