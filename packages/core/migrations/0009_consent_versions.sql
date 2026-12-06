-- Реестр версий согласия на обработку персональных данных (US-24/T-01).
--
-- Версия — дата редакции текста согласия (YYYY-MM-DD), а не номер схемы.
-- Реестр append-only: изменить или удалить утверждённую редакцию нельзя,
-- исправление оформляется новой версией. Активна последняя по approved_at
-- редакция; отдельного флага нет, поэтому появление новой версии — обычный
-- INSERT и не требует UPDATE данных (guard аддитивности миграций).
--
-- document_url ведёт на неизменяемую копию текста: у каждой версии свой
-- /consent-<version>.html, а /consent.html показывает действующую редакцию.
-- Публичный доступ к таблице закрыт, читает её роль приложения.

CREATE TABLE consent_versions (
  version text PRIMARY KEY,
  document_url text NOT NULL,
  approved_by text NOT NULL,
  approved_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT consent_versions_version_format
    CHECK (version ~ '^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'),
  -- Путь только локальный: protocol-relative //host и внешние URL не годятся.
  CONSTRAINT consent_versions_document_url_local
    CHECK (document_url ~ '^/[^/]'),
  CONSTRAINT consent_versions_approved_by_not_blank
    CHECK (btrim(approved_by) <> '')
);

-- Активная версия выбирается по approved_at DESC; индекс поддерживает выбор
-- последней редакции без сортировки всей таблицы.
CREATE INDEX consent_versions_approved_idx
  ON consent_versions (approved_at DESC, version DESC);

COMMENT ON TABLE consent_versions IS
  'Версии согласия на обработку ПДн (US-24/T-01). Append-only; активна последняя по approved_at.';

CREATE FUNCTION reject_consent_version_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'consent_versions append-only: % запрещён', TG_OP
    USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER consent_versions_append_only
BEFORE UPDATE OR DELETE ON consent_versions
FOR EACH ROW EXECUTE FUNCTION reject_consent_version_mutation();

CREATE TRIGGER consent_versions_no_truncate
BEFORE TRUNCATE ON consent_versions
FOR EACH STATEMENT EXECUTE FUNCTION reject_consent_version_mutation();

-- Редакция 29.11.2026 действовала до появления хранения в PostgreSQL: она
-- нужна, чтобы старые заявки ссылались на существующую версию. Текст сохранён
-- в /consent-2026-11-29.html.
INSERT INTO consent_versions (version, document_url, approved_by, approved_at)
VALUES
  ('2026-11-29', '/consent-2026-11-29.html', 'owner', '2026-11-29T12:00:00+04:00'),
  ('2026-12-06', '/consent-2026-12-06.html', 'owner', '2026-12-06T12:00:00+04:00');

-- Ссылочная целостность для новых заявок. NOT VALID не блокирует выкат, если
-- в старой базе окажется версия, которой нет в реестре; новые значения
-- проверяются всегда.
ALTER TABLE requests
  ADD CONSTRAINT requests_consent_version_ref
  FOREIGN KEY (consent_version) REFERENCES consent_versions (version)
  ON UPDATE RESTRICT ON DELETE RESTRICT
  NOT VALID;

-- Версия согласия — доказательство того, под каким текстом создана заявка.
-- Переписать её после создания нельзя: это подмена доказательства, а не
-- обычная правка. Исправление — новая заявка с записью в аудите.
CREATE FUNCTION reject_request_consent_version_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.consent_version IS DISTINCT FROM OLD.consent_version THEN
    RAISE EXCEPTION 'requests.consent_version неизменяема: % → %',
      OLD.consent_version, NEW.consent_version
      USING ERRCODE = '23514',
            CONSTRAINT = 'requests_consent_version_immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER requests_consent_version_immutable
BEFORE UPDATE OF consent_version ON requests
FOR EACH ROW EXECUTE FUNCTION reject_request_consent_version_change();

REVOKE ALL ON TABLE consent_versions FROM PUBLIC;
