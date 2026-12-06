-- Политика хранения и состояние retention-джобы (US-24/T-02).
--
-- retention_policy — утверждённые сроки по типам данных. Срок задаётся
-- интервалом PostgreSQL: 12 месяцев для заявок/аудита — календарные месяцы,
-- 30 дней для логов/бэкапов — дни. NULL = хранить бессрочно (доказательства
-- согласия). Обработчик db выполняет джоба, external — внешний механизм
-- (backup.sh, logrotate), который только отражается в отчёте.
--
-- retention_state — последний apply-запуск (singleton): по нему строятся
-- метрики. Dry-run состояние не пишет, чтобы не стирать ошибку/счётчики
-- реального запуска. Отчёт содержит только счётчики и коды, без ПДн.

CREATE TABLE retention_policy (
  data_type text PRIMARY KEY,
  retention interval,
  action text NOT NULL,
  handler text NOT NULL,
  basis text NOT NULL,
  mechanism text,
  approved_by text NOT NULL,
  approved_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT retention_policy_data_type_format
    CHECK (data_type ~ '^[a-z][a-z0-9_]*$'),
  CONSTRAINT retention_policy_action_valid
    CHECK (action IN ('delete', 'anonymize', 'keep')),
  CONSTRAINT retention_policy_handler_valid
    CHECK (handler IN ('db', 'external')),
  CONSTRAINT retention_policy_retention_positive
    CHECK (retention IS NULL OR retention > interval '0'),
  -- keep — бессрочное хранение; delete/anonymize обязаны иметь срок.
  CONSTRAINT retention_policy_retention_matches_action
    CHECK (
      (action = 'keep' AND retention IS NULL) OR
      (action <> 'keep' AND retention IS NOT NULL)
    ),
  CONSTRAINT retention_policy_basis_not_blank CHECK (btrim(basis) <> ''),
  -- Внешний механизм обязан быть назван, иначе срок нечем проверить.
  CONSTRAINT retention_policy_external_mechanism
    CHECK (handler <> 'external' OR (mechanism IS NOT NULL AND btrim(mechanism) <> '')),
  CONSTRAINT retention_policy_approved_by_not_blank CHECK (btrim(approved_by) <> '')
);

CREATE TRIGGER retention_policy_touch_updated_at
BEFORE UPDATE ON retention_policy
FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Политика R1 (решение владельца 2026-12-06). bookings появится в US-04:
-- до этого таблицы нет, и джоба честно сообщает table_absent.
INSERT INTO retention_policy (
  data_type, retention, action, handler, basis, mechanism, approved_by, approved_at
) VALUES
  ('requests', interval '12 months', 'anonymize', 'db',
   'US-24: 12 месяцев после мероприятия/последнего контакта, затем обезличивание',
   NULL, 'owner', '2026-12-06T12:00:00+04:00'),
  ('bookings', interval '12 months', 'anonymize', 'db',
   'US-24: 12 месяцев после мероприятия/последнего контакта, затем обезличивание',
   NULL, 'owner', '2026-12-06T12:00:00+04:00'),
  ('audit_events', interval '12 months', 'delete', 'db',
   'US-24: аудит изменений — 12 месяцев',
   NULL, 'owner', '2026-12-06T12:00:00+04:00'),
  ('idempotency_keys', interval '1 day', 'delete', 'db',
   'US-24/T-02, TD-012: истёкший ключ идемпотентности не нужен, заявка остаётся',
   NULL, 'owner', '2026-12-06T12:00:00+04:00'),
  ('logs', interval '30 days', 'delete', 'external',
   'US-24: технические журналы — 30 дней',
   'systemd-journald MaxRetentionSec=30day; logrotate /var/log/uyut-*.log',
   'owner', '2026-12-06T12:00:00+04:00'),
  ('backups', interval '30 days', 'delete', 'external',
   'US-24: резервные копии — 30 дней',
   'deploy/backup.sh retention',
   'owner', '2026-12-06T12:00:00+04:00'),
  ('consent_versions', NULL, 'keep', 'db',
   'US-24/T-01: редакции согласия — доказательство, бессрочно',
   NULL, 'owner', '2026-12-06T12:00:00+04:00');

CREATE TABLE retention_state (
  id smallint PRIMARY KEY DEFAULT 1,
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  status text NOT NULL,
  report jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_code text,
  CONSTRAINT retention_state_singleton CHECK (id = 1),
  CONSTRAINT retention_state_status_valid CHECK (status IN ('ok', 'failed')),
  CONSTRAINT retention_state_report_object CHECK (jsonb_typeof(report) = 'object'),
  CONSTRAINT retention_state_error_code_format
    CHECK (error_code IS NULL OR error_code ~ '^[A-Za-z][A-Za-z0-9_.:-]{0,63}$')
);

-- Удаление аудита по сроку — управляемая операция, а не обычный DELETE.
-- Джоба выставляет transaction-local cutoff, и триггер разрешает удалить
-- только строки старше него. Обычный UPDATE/TRUNCATE и DELETE без cutoff
-- по-прежнему запрещены; роль приложения владеет таблицей (TD-006), поэтому
-- это защита от случайного удаления, а не граница безопасности.
CREATE OR REPLACE FUNCTION reject_audit_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  retention_before text;
  policy_cutoff timestamptz;
BEGIN
  IF TG_OP = 'DELETE' THEN
    retention_before := current_setting('uyut.audit_retention_before', true);
    IF retention_before IS NOT NULL AND btrim(retention_before) <> '' THEN
      -- Cutoff нельзя сделать мягче утверждённой политики: иначе одна
      -- настройка удалила бы свежий аудит. now() и срок берутся из БД.
      SELECT now() - retention
        INTO policy_cutoff
        FROM retention_policy
       WHERE data_type = 'audit_events'
         AND action = 'delete'
         AND retention IS NOT NULL;
      -- Допуск на расхождение часов процесса и БД: не больше минуты.
      IF policy_cutoff IS NOT NULL
         AND retention_before::timestamptz <= policy_cutoff + interval '1 minute'
         AND OLD.created_at < retention_before::timestamptz THEN
        RETURN OLD;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'audit_events append-only: % запрещён', TG_OP
    USING ERRCODE = '42501';
END;
$$;

-- Джоба выбирает только финальные заявки, но фильтр по updated_at помогает
-- индексу; GREATEST(updated_at, desired_start_at) проверяется поверх.
CREATE INDEX requests_retention_idx
  ON requests (updated_at)
  WHERE status IN ('declined', 'cancelled', 'completed', 'no_show');

REVOKE ALL ON TABLE retention_policy, retention_state FROM PUBLIC;
