-- Heartbeat worker'а (US-23/T-03): свежесть для /api/ready и worker health.
--
-- Одна строка на worker_id: worker периодически обновляет last_seen_at.
-- Аддитивная миграция: старый образ не знает таблицу и продолжает работать.
-- ПДн нет: только идентификатор процесса и время.

CREATE TABLE worker_heartbeats (
  worker_id text PRIMARY KEY,
  last_seen_at timestamptz NOT NULL,
  CONSTRAINT worker_heartbeats_id_not_blank CHECK (btrim(worker_id) <> ''),
  CONSTRAINT worker_heartbeats_id_length CHECK (length(worker_id) <= 64)
);

-- Публичных прав нет: доступ только у роли приложения.
REVOKE ALL ON TABLE worker_heartbeats FROM PUBLIC;