-- Retention outbox (US-05/T-06).
--
-- Отправленные события чистятся по времени доставки, поэтому выборка
-- `status = 'sent' AND sent_at < $1` должна идти по индексу, а не сканировать
-- всю очередь. Частичный индекс не растёт вместе с pending/failed/dead.
-- `outbox_events_created_idx` из 0005 остаётся для метрик и не является
-- retention-индексом.
--
-- Миграция аддитивная: старый образ приложения работает с новой схемой, но
-- запускать `db:migrate` старым образом нельзя — runner не найдёт эту версию
-- в своём каталоге.

CREATE INDEX outbox_events_sent_retention_idx
  ON outbox_events (sent_at)
  WHERE status = 'sent';
