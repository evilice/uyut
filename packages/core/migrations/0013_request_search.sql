-- Поиск заявок (US-02/T-06): подстрочный поиск по имени и контакту без
-- полного сканирования. Точные фильтры (номер, контакт, статус, даты)
-- обслуживают индексы US-02/T-01; триграммы нужны для ILIKE '%...%'.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX requests_client_name_trgm_idx
  ON requests USING gin (client_name gin_trgm_ops);
CREATE INDEX requests_contact_value_trgm_idx
  ON requests USING gin (contact_value gin_trgm_ops);

-- Стабильная сортировка списка (created_at DESC, id DESC) и первая страница
-- без фильтров: без этого индекса входящие читали бы таблицу целиком.
CREATE INDEX requests_created_idx ON requests (created_at DESC, id DESC);
