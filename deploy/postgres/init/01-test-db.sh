#!/bin/sh
# Создаёт отдельную тестовую БД при первом запуске контейнера.
# Официальный entrypoint выполняет этот файл с правами POSTGRES_USER.
set -eu

if [ -n "${POSTGRES_TEST_DB:-}" ] && [ "$POSTGRES_TEST_DB" != "$POSTGRES_DB" ]; then
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
    -c "CREATE DATABASE \"$POSTGRES_TEST_DB\";"
fi
