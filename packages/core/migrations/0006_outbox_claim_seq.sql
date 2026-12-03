-- Fencing-токен worker'а outbox (US-05/T-03).
--
-- attempts нельзя использовать как токен аренды: ручной повтор dead-letter
-- сбрасывает attempts в 0, и старый worker с прежним attempts мог бы снова
-- совпасть с новой арендой. claim_seq растёт при каждом захвате и никогда не
-- сбрасывается, поэтому устаревший worker не перезапишет чужое состояние.
--
-- Миграция аддитивная: старый образ не знает колонку, default 0 сохраняет
-- совместимость.

ALTER TABLE outbox_events
  ADD COLUMN claim_seq bigint NOT NULL DEFAULT 0;

ALTER TABLE outbox_events
  ADD CONSTRAINT outbox_events_claim_seq_nonnegative CHECK (claim_seq >= 0);
