-- Outbox для доставки событий (US-05/T-02).
--
-- Событие пишется в той же транзакции, что и изменение домена, поэтому
-- рестарт процесса не теряет его. Worker (T-03) выбирает готовые события,
-- отправляет их и only then помечает sent; payload после успешной отправки
-- очищается, метаданные события остаются.
--
-- dedupe_key — бизнес-факт, а не транспортная попытка: повтор операции с тем
-- же ключом не создаёт второе событие. payload — только IDs, статусы и
-- технические коды; контакты, имя клиента и текст в него не попадают.
--
-- Миграция аддитивная: старый образ не знает таблицу и продолжает работать.

CREATE TABLE outbox_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type text NOT NULL,
  version integer NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  dedupe_key text NOT NULL,
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  CONSTRAINT outbox_events_dedupe_key_unique UNIQUE (dedupe_key),
  CONSTRAINT outbox_events_type_format
    CHECK (type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  CONSTRAINT outbox_events_version_positive CHECK (version >= 1),
  CONSTRAINT outbox_events_payload_object CHECK (jsonb_typeof(payload) = 'object'),
  CONSTRAINT outbox_events_status_valid
    CHECK (status IN ('pending', 'sent', 'failed', 'dead')),
  CONSTRAINT outbox_events_attempts_nonnegative CHECK (attempts >= 0),
  CONSTRAINT outbox_events_dedupe_key_not_blank CHECK (btrim(dedupe_key) <> ''),
  CONSTRAINT outbox_events_dedupe_key_length CHECK (length(dedupe_key) <= 255),
  -- Отправленное событие обязано иметь время отправки: иначе worker не может
  -- восстановить, когда произошла доставка, а метрика lag станет недостоверной.
  CONSTRAINT outbox_events_sent_pair
    CHECK ((status = 'sent') = (sent_at IS NOT NULL)),
  -- Причина отказа не должна быть пустой: пустая строка скрыла бы ошибку.
  CONSTRAINT outbox_events_last_error_not_blank
    CHECK (last_error IS NULL OR btrim(last_error) <> '')
);

-- Выборка worker'а: только неотправленные события, готовые к попытке.
-- Частичный индекс не растёт вместе с отправленными и dead-letter строками.
CREATE INDEX outbox_events_due_idx
  ON outbox_events (next_attempt_at, created_at)
  WHERE status IN ('pending', 'failed');

-- Возраст старейшего события и retention по created_at.
CREATE INDEX outbox_events_created_idx ON outbox_events (created_at);

-- Публичных прав на очередь нет: только роль приложения.
REVOKE ALL ON TABLE outbox_events FROM PUBLIC;
