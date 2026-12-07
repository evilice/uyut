-- TD-006, независимое ревью: триггерные функции не должны зависеть от
-- search_path вызывающего.
--
-- reject_audit_mutation() читал retention_policy без схемы. pg_temp ищется
-- первым, поэтому роль приложения могла создать временную retention_policy,
-- выставить будущий cutoff и удалить свежую строку аудита в обход политики.
-- Теперь функция читает public.retention_policy и исполняется с
-- search_path = pg_catalog.
--
-- Тем же способом закрыты временные подмены services/service_resources
-- (обход «услуга обязана иметь ресурс») и settings_versions (обновление
-- настройки без записи истории).

CREATE OR REPLACE FUNCTION reject_audit_mutation() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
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
        FROM public.retention_policy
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

CREATE OR REPLACE FUNCTION assert_service_has_resource() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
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
    IF EXISTS (SELECT 1 FROM public.services WHERE id = target)
       AND NOT EXISTS (
         SELECT 1 FROM public.service_resources WHERE service_id = target
       ) THEN
      RAISE EXCEPTION 'Услуга % должна быть связана хотя бы с одним ресурсом', target
        USING ERRCODE = '23514',
              CONSTRAINT = 'services_resource_required';
    END IF;
  END LOOP;

  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION archive_setting_version() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.version <= OLD.version THEN
    RAISE EXCEPTION 'settings.version должен возрастать: % → %', OLD.version, NEW.version
      USING ERRCODE = '23514',
            CONSTRAINT = 'settings_version_must_grow';
  END IF;

  INSERT INTO public.settings_versions (key, value, version, changed_by, changed_at)
  VALUES (OLD.key, OLD.value, OLD.version, OLD.updated_by, OLD.updated_at);

  -- История фиксирует время предыдущей версии, а сама настройка — время
  -- текущего изменения.
  NEW.updated_at := now();

  RETURN NEW;
END;
$$;
