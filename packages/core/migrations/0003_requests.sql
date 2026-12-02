-- Заявки, история статусов и ключи идемпотентности (US-02/T-01).
--
-- Заявка — управляемый лид: она существует без слота и брони, номер стабилен,
-- контакты хранятся нормализованными, а сырой снимок формы — в payload.
-- История статусов и ключи идемпотентности не должны теряться при правках
-- заявки, поэтому связаны внешними ключами без каскадного удаления.

CREATE TABLE requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Человекочитаемый номер. Публичные ссылки используют UUID, а не номер.
  number bigint GENERATED ALWAYS AS IDENTITY,
  source text NOT NULL,
  form_type text NOT NULL,
  status text NOT NULL DEFAULT 'new',
  client_name text NOT NULL,
  -- Нормализованное значение контакта: телефон в +7..., e-mail в нижнем
  -- регистре. Исходный ввод остаётся в payload.
  contact_type text NOT NULL,
  contact_value text NOT NULL,
  comment text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  consent_version text NOT NULL,
  service_id uuid REFERENCES services (id) ON DELETE RESTRICT,
  resource_id uuid REFERENCES resources (id) ON DELETE RESTRICT,
  desired_start_at timestamptz,
  people integer NOT NULL DEFAULT 1,
  address text,
  price_snapshot numeric(12, 2),
  first_response_at timestamptz,
  dedupe_hint text,
  assigned_to uuid,
  assigned_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT requests_number_unique UNIQUE (number),
  CONSTRAINT requests_source_valid CHECK (source IN ('site', 'admin')),
  CONSTRAINT requests_form_type_valid
    CHECK (form_type IN ('booking', 'event', 'certificate')),
  CONSTRAINT requests_status_valid
    CHECK (status IN (
      'new', 'conflict', 'pending', 'confirmed',
      'declined', 'cancelled', 'completed', 'no_show'
    )),
  CONSTRAINT requests_client_name_not_blank CHECK (btrim(client_name) <> ''),
  CONSTRAINT requests_contact_type_valid
    CHECK (contact_type IN ('phone', 'email', 'telegram', 'max')),
  CONSTRAINT requests_contact_value_not_blank CHECK (btrim(contact_value) <> ''),
  CONSTRAINT requests_email_lowercase
    CHECK (contact_type <> 'email' OR contact_value = lower(contact_value)),
  CONSTRAINT requests_payload_object CHECK (jsonb_typeof(payload) = 'object'),
  CONSTRAINT requests_consent_version_not_blank CHECK (btrim(consent_version) <> ''),
  CONSTRAINT requests_people_positive CHECK (people >= 1),
  CONSTRAINT requests_address_not_blank
    CHECK (address IS NULL OR btrim(address) <> ''),
  CONSTRAINT requests_price_nonnegative
    CHECK (price_snapshot IS NULL OR price_snapshot >= 0),
  CONSTRAINT requests_version_positive CHECK (version >= 1),
  CONSTRAINT requests_first_response_after_creation
    CHECK (first_response_at IS NULL OR first_response_at >= created_at),
  CONSTRAINT requests_dedupe_hint_not_blank
    CHECK (dedupe_hint IS NULL OR btrim(dedupe_hint) <> ''),
  -- Назначение и время назначения выставляются вместе: половина пары
  -- оставила бы заявку в неопределённом состоянии.
  CONSTRAINT requests_assigned_pair
    CHECK ((assigned_to IS NULL) = (assigned_at IS NULL))
);

CREATE TRIGGER requests_touch_updated_at
BEFORE UPDATE ON requests
FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Номер заявки стабилен: GENERATED ALWAYS запрещает явную вставку, а триггер
-- закрывает UPDATE ... number = DEFAULT, который иначе выдал бы новый номер.
CREATE FUNCTION reject_request_number_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.number IS DISTINCT FROM OLD.number THEN
    RAISE EXCEPTION 'requests.number неизменяем: % → %', OLD.number, NEW.number
      USING ERRCODE = '23514',
            CONSTRAINT = 'requests_number_immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER requests_number_immutable
BEFORE UPDATE OF number ON requests
FOR EACH ROW EXECUTE FUNCTION reject_request_number_change();

-- version — основание оптимистической блокировки. Любое изменение заявки
-- обязано поднять версию, иначе два администратора молча перезапишут друг
-- друга, а проверка expectedVersion этого не заметит.
CREATE FUNCTION require_request_version_growth() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.version <= OLD.version THEN
    RAISE EXCEPTION 'requests.version должен возрастать: % → %', OLD.version, NEW.version
      USING ERRCODE = '23514',
            CONSTRAINT = 'requests_version_must_grow';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER requests_version_must_grow
BEFORE UPDATE ON requests
FOR EACH ROW EXECUTE FUNCTION require_request_version_growth();

-- Статус + дата создания — основание входящих и «Сегодня».
CREATE INDEX requests_status_created_idx ON requests (status, created_at DESC);
-- Нормализованный контакт используется для поиска клиента и подсказки дубля.
-- Значение стоит первым: поиск идёт по контакту, тип — уточняющий фильтр.
CREATE INDEX requests_contact_idx ON requests (contact_value, contact_type);
CREATE INDEX requests_desired_start_idx
  ON requests (desired_start_at)
  WHERE desired_start_at IS NOT NULL;
CREATE INDEX requests_assigned_idx
  ON requests (assigned_to, status)
  WHERE assigned_to IS NOT NULL;
-- Проверка внешних ключей при архивации услуги/ресурса и фильтры по ним.
CREATE INDEX requests_service_idx
  ON requests (service_id)
  WHERE service_id IS NOT NULL;
CREATE INDEX requests_resource_idx
  ON requests (resource_id)
  WHERE resource_id IS NOT NULL;

CREATE TABLE request_status_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id uuid NOT NULL REFERENCES requests (id) ON DELETE RESTRICT,
  from_status text,
  to_status text NOT NULL,
  actor text NOT NULL,
  source text NOT NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT request_status_history_from_status_valid
    CHECK (from_status IS NULL OR from_status IN (
      'new', 'conflict', 'pending', 'confirmed',
      'declined', 'cancelled', 'completed', 'no_show'
    )),
  CONSTRAINT request_status_history_to_status_valid
    CHECK (to_status IN (
      'new', 'conflict', 'pending', 'confirmed',
      'declined', 'cancelled', 'completed', 'no_show'
    )),
  -- Создание заявки — единственный переход без предыдущего статуса.
  CONSTRAINT request_status_history_status_change
    CHECK (from_status IS NULL OR from_status <> to_status),
  CONSTRAINT request_status_history_creation_to_new
    CHECK (from_status IS NOT NULL OR to_status = 'new'),
  CONSTRAINT request_status_history_actor_not_blank CHECK (btrim(actor) <> ''),
  CONSTRAINT request_status_history_source_valid
    CHECK (source IN (
      'site', 'admin', 'admin_ui', 'max_callback', 'max_text', 'system', 'ai'
    )),
  CONSTRAINT request_status_history_reason_not_blank
    CHECK (reason IS NULL OR btrim(reason) <> '')
);

CREATE INDEX request_status_history_request_idx
  ON request_status_history (request_id, created_at, id);

-- Создание заявки фиксируется ровно одной строкой с from_status IS NULL;
-- повторная строка «создание» исказила бы таймлайн и метрики.
CREATE UNIQUE INDEX request_status_history_creation_unique
  ON request_status_history (request_id)
  WHERE from_status IS NULL;

CREATE FUNCTION reject_request_history_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'request_status_history append-only: % запрещён', TG_OP
    USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER request_status_history_append_only
BEFORE UPDATE OR DELETE ON request_status_history
FOR EACH ROW EXECUTE FUNCTION reject_request_history_mutation();

CREATE TRIGGER request_status_history_no_truncate
BEFORE TRUNCATE ON request_status_history
FOR EACH STATEMENT EXECUTE FUNCTION reject_request_history_mutation();

-- Ключ идемпотентности привязан к созданной заявке. Повтор с тем же ключом
-- возвращает эту заявку, а не создаёт вторую; срок жизни позволяет убрать
-- устаревшие ключи, не теряя саму заявку.
CREATE TABLE idempotency_keys (
  scope text NOT NULL,
  key text NOT NULL,
  request_id uuid NOT NULL REFERENCES requests (id) ON DELETE RESTRICT,
  request_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key),
  CONSTRAINT idempotency_keys_scope_not_blank CHECK (btrim(scope) <> ''),
  CONSTRAINT idempotency_keys_key_not_blank CHECK (btrim(key) <> ''),
  CONSTRAINT idempotency_keys_request_hash_not_blank
    CHECK (btrim(request_hash) <> ''),
  -- Ограничения длины держат ключи в пределах btree-индекса: иначе слишком
  -- длинный Idempotency-Key падал бы на индексе, а не на валидации.
  CONSTRAINT idempotency_keys_scope_length CHECK (length(scope) <= 64),
  CONSTRAINT idempotency_keys_key_length CHECK (length(key) <= 255),
  CONSTRAINT idempotency_keys_request_hash_length
    CHECK (length(request_hash) <= 255),
  CONSTRAINT idempotency_keys_expiry_after_creation
    CHECK (expires_at > created_at)
);

CREATE INDEX idempotency_keys_request_idx ON idempotency_keys (request_id);
CREATE INDEX idempotency_keys_expires_idx ON idempotency_keys (expires_at);

-- Публичных прав на заявки, историю и ключи нет; доступ остаётся только у
-- роли приложения.
REVOKE ALL ON TABLE requests, request_status_history, idempotency_keys FROM PUBLIC;
REVOKE ALL ON SEQUENCE requests_number_seq, request_status_history_id_seq FROM PUBLIC;
