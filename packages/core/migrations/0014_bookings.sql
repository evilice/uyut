-- Брони и ограничение пересечений (US-04/T-01).
--
-- Заявка — не бронь: pending не занимает слот, доступность уменьшает только
-- confirmed. Пересечение подтверждённых броней одного ресурса запрещено
-- EXCLUDE-ограничением, а не только проверкой в коде.
--
-- Длительность и буферы копируются из услуги на момент подтверждения:
-- изменение правил услуги не двигает занятость существующих броней.
-- Имени/телефона/e-mail в брони нет — ПДн остаются в заявке; адрес выезда
-- хранится здесь и обезличивается retention-джобой (US-24).

CREATE TABLE bookings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES requests (id) ON DELETE RESTRICT,
  resource_id uuid NOT NULL REFERENCES resources (id) ON DELETE RESTRICT,
  service_id uuid NOT NULL REFERENCES services (id) ON DELETE RESTRICT,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  occupied_starts_at timestamptz NOT NULL,
  occupied_ends_at timestamptz NOT NULL,
  -- Снимки правил услуги на момент подтверждения.
  duration_min integer NOT NULL,
  buffer_before_min integer NOT NULL DEFAULT 0,
  buffer_after_min integer NOT NULL DEFAULT 0,
  price_snapshot numeric(12, 2),
  people integer NOT NULL DEFAULT 1,
  address text,
  status text NOT NULL DEFAULT 'pending',
  created_by text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bookings_status_valid
    CHECK (status IN (
      'pending', 'confirmed', 'declined', 'cancelled', 'completed', 'no_show'
    )),
  CONSTRAINT bookings_people_positive CHECK (people >= 1),
  CONSTRAINT bookings_address_not_blank
    CHECK (address IS NULL OR btrim(address) <> ''),
  CONSTRAINT bookings_price_nonnegative
    CHECK (price_snapshot IS NULL OR price_snapshot >= 0),
  CONSTRAINT bookings_duration_positive CHECK (duration_min > 0),
  CONSTRAINT bookings_buffers_nonnegative
    CHECK (buffer_before_min >= 0 AND buffer_after_min >= 0),
  CONSTRAINT bookings_version_positive CHECK (version >= 1),
  CONSTRAINT bookings_created_by_not_blank CHECK (btrim(created_by) <> ''),
  CONSTRAINT bookings_interval_order CHECK (ends_at > starts_at),
  -- Занятость обязана совпадать со снимками буферов: иначе код смог бы
  -- записать бронь, которая занимает не тот интервал, что видит клиент.
  CONSTRAINT bookings_occupied_before
    CHECK (occupied_starts_at = starts_at - buffer_before_min * interval '1 minute'),
  CONSTRAINT bookings_occupied_after
    CHECK (occupied_ends_at = ends_at + buffer_after_min * interval '1 minute'),
  -- Избыточен при interval_order + buffers_nonnegative + occupied_before/after
  -- (занятость заведомо положительна), но оставлен как явная защита инварианта
  -- «положительный интервал» из карточки: отдельное нарушение невозможно.
  CONSTRAINT bookings_occupied_order CHECK (occupied_ends_at > occupied_starts_at),
  -- Две подтверждённые брони одного ресурса не пересекаются даже без
  -- проверки в коде. Стык [start, end) разрешён. pending и финальные
  -- статусы в ограничении не участвуют.
  CONSTRAINT bookings_no_overlap EXCLUDE USING gist (
    resource_id WITH =,
    tstzrange(occupied_starts_at, occupied_ends_at, '[)') WITH &&
  ) WHERE (status = 'confirmed')
);

CREATE TRIGGER bookings_touch_updated_at
BEFORE UPDATE ON bookings
FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- version — основание оптимистической блокировки (как у requests): любое
-- изменение брони обязано поднять версию.
CREATE FUNCTION require_booking_version_growth() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.version <= OLD.version THEN
    RAISE EXCEPTION 'bookings.version должен возрастать: % → %', OLD.version, NEW.version
      USING ERRCODE = '23514',
            CONSTRAINT = 'bookings_version_must_grow';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bookings_version_must_grow
BEFORE UPDATE ON bookings
FOR EACH ROW EXECUTE FUNCTION require_booking_version_growth();

-- Одна активная бронь на заявку: повторное «Подтвердить» не создаёт дубль.
-- После отмены/отказа заявка может получить новую бронь.
CREATE UNIQUE INDEX bookings_active_request_unique
  ON bookings (request_id)
  WHERE status IN ('pending', 'confirmed');

-- Календарь ресурса и проверка внешнего ключа при архивации ресурса.
CREATE INDEX bookings_resource_starts_idx ON bookings (resource_id, starts_at);
-- Фильтры по статусу: входящие pending, подтверждённые за период.
CREATE INDEX bookings_status_starts_idx ON bookings (status, starts_at);
-- Частичный уникальный индекс покрывает только активные брони, а проверка
-- FK при удалении заявки ищет брони в любом статусе.
CREATE INDEX bookings_request_idx ON bookings (request_id);
CREATE INDEX bookings_service_idx ON bookings (service_id);

-- Retention-джоба выбирает финальные брони по updated_at (как requests в
-- 0010); GREATEST(updated_at, ends_at) и address IS NOT NULL проверяются
-- поверх. Без индекса каждая пачка сканировала бы все финальные брони.
CREATE INDEX bookings_retention_idx
  ON bookings (updated_at)
  WHERE status IN ('declined', 'cancelled', 'completed', 'no_show');

-- Интервальный индекс для выборки занятости (US-03/T-02) создаёт само
-- EXCLUDE-ограничение: GiST по (resource_id, tstzrange(occupied_*)) с
-- предикатом status = 'confirmed'. Запрос занятости обязан использовать то
-- же выражение tstzrange и тот же предикат, иначе индекс не применится.

-- Публичных прав на брони нет; доступ остаётся только у роли приложения.
REVOKE ALL ON TABLE bookings FROM PUBLIC;
-- Бронь не удаляется приложением: отмена — это статус, retention
-- обезличивает адрес. Default privileges (0011) выдали DELETE — отзываем.
REVOKE DELETE ON bookings FROM uyut_app;
