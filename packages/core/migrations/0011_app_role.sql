-- TD-006: отдельная роль приложения без владения таблицами и DDL.
--
-- Миграции и бэкапы по-прежнему выполняются под POSTGRES_USER — владельцем
-- схемы. API и worker подключаются как uyut_app: только DML на данные,
-- без владения объектами, без CREATE на public и без возможности отключить
-- append-only триггеры аудита.
--
-- Пароля в этой миграции нет: `db:migrate` выставляет его из
-- POSTGRES_APP_PASSWORD и повторяет раздачу прав после pg_restore --no-acl.
-- Роль кластерная, поэтому создание идемпотентно (CREATE ROLE IF NOT EXISTS
-- в PostgreSQL нет).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'uyut_app') THEN
    CREATE ROLE uyut_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END;
$$;

-- Повторный прогон или ручное создание роли не должны вернуть опасные
-- атрибуты. Пароль не трогаем: его выставляет CLI.
ALTER ROLE uyut_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- Если роль уже владеет объектами, DDL и отключение триггеров для неё
-- доступны, и выкат должен упасть явно, а не сделать вид, что TD-006 закрыт.
-- Проверяем таблицы, схемы, функции и текущую БД: владелец функции может
-- подменить её на no-op, владелец схемы — создать объекты.
DO $$
DECLARE
  owned bigint;
BEGIN
  SELECT count(*) INTO owned
    FROM (
      SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relowner = 'uyut_app'::regrole
         AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND n.nspname NOT LIKE 'pg_temp_%'
         AND n.nspname NOT LIKE 'pg_toast%'
      UNION ALL
      SELECT 1
        FROM pg_namespace n
       WHERE n.nspowner = 'uyut_app'::regrole
         AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND n.nspname NOT LIKE 'pg_temp_%'
         AND n.nspname NOT LIKE 'pg_toast%'
      UNION ALL
      SELECT 1
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.proowner = 'uyut_app'::regrole
         AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND n.nspname NOT LIKE 'pg_temp_%'
         AND n.nspname NOT LIKE 'pg_toast%'
      UNION ALL
      SELECT 1
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
       WHERE t.typowner = 'uyut_app'::regrole
         AND t.typrelid = 0
         AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND n.nspname NOT LIKE 'pg_temp_%'
         AND n.nspname NOT LIKE 'pg_toast%'
      UNION ALL
      SELECT 1
        FROM pg_extension e
       WHERE e.extowner = 'uyut_app'::regrole
      UNION ALL
      SELECT 1
        FROM pg_database d
       WHERE d.datname = current_database()
         AND d.datdba = 'uyut_app'::regrole
    ) owned_objects;
  IF owned > 0 THEN
    RAISE EXCEPTION
      'uyut_app владеет % объектами: роль приложения должна быть без владения (TD-006)',
      owned;
  END IF;
END;
$$;

-- Членство в любой роли вернуло бы лишние права (включая SET ROLE к
-- владельцу). Роль приложения должна быть самостоятельной.
DO $$
DECLARE
  parent text;
BEGIN
  SELECT granted.rolname INTO parent
    FROM pg_auth_members m
    JOIN pg_roles granted ON granted.oid = m.roleid
    JOIN pg_roles member ON member.oid = m.member
   WHERE member.rolname = 'uyut_app'
   LIMIT 1;
  IF parent IS NOT NULL THEN
    RAISE EXCEPTION
      'uyut_app является участником роли %: уберите membership (TD-006)',
      parent;
  END IF;
END;
$$;

-- Нормализуем права: прямой GRANT от DBA или прошлой настройки не должен
-- оставить CREATE/TRUNCATE/TRIGGER/REFERENCES или запись в справочники.
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM uyut_app;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM uyut_app;
REVOKE ALL ON SCHEMA public FROM uyut_app;
GRANT USAGE ON SCHEMA public TO uyut_app;
-- Новые объекты в public создают только владелец и миграции.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- DML на существующие таблицы и последовательности. TRUNCATE, REFERENCES,
-- TRIGGER и DDL не выдаются.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO uyut_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO uyut_app;

-- Аудит: вставка и чтение, удаление только через retention-триггер,
-- который сверяет cutoff с retention_policy. UPDATE не нужен.
REVOKE UPDATE ON audit_events FROM uyut_app;
-- Заявка не удаляется приложением (retention обезличивает), история статусов
-- append-only, служебные состояния не чистятся вручную.
REVOKE DELETE ON requests FROM uyut_app;
REVOKE UPDATE, DELETE ON request_status_history FROM uyut_app;
REVOKE DELETE ON worker_heartbeats FROM uyut_app;
REVOKE DELETE ON retention_state FROM uyut_app;
-- Политика хранения и согласия — доказательства, приложению только чтение.
REVOKE INSERT, UPDATE, DELETE ON retention_policy FROM uyut_app;
REVOKE INSERT, UPDATE, DELETE ON consent_versions FROM uyut_app;
-- История настроек пополняется триггером, но не редактируется приложением.
REVOKE UPDATE, DELETE ON settings_versions FROM uyut_app;
-- schema_migrations приложению нужно только читать (readiness).
REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM uyut_app;

-- Будущие таблицы/последовательности этого владельца получают те же права.
-- Append-only и справочные таблицы обязаны отдельно отзывать лишнее в своей
-- миграции. Сначала снимаем ранее выданные default privileges: иначе DBA-шный
-- GRANT TRUNCATE/TRIGGER/REFERENCES остался бы на всех новых таблицах.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON TABLES FROM uyut_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM uyut_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO uyut_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO uyut_app;
