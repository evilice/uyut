#!/usr/bin/env bash
# Проверенное восстановление бэкапа PostgreSQL (US-23/T-02).
#
# Что делает:
#   - выбирает бэкап: аргумент $1, RESTORE_BACKUP_FILE или самый свежий файл
#     в BACKUP_DIR;
#   - сверяет sha256 с метаданными и возраст бэкапа (по умолчанию ≤ 24 ч);
#   - расшифровывает архив во временный каталог с правами 700;
#   - создаёт временную БД в контейнере db и восстанавливает дамп туда;
#     прод-БД и тестовая БД не затрагиваются;
#   - smoke: schema_migrations, ключевые таблицы, чтение заявок, истории,
#     аудита и outbox; в отчёт идут только счётчики и номер заявки, без ПДн;
#   - удаляет временную БД и расшифрованный файл при любом исходе;
#   - пишет отчёт last-restore.json, строку в restore-history.jsonl и
#     Prometheus-textfile restore.prom (US-23/T-04);
#   - фиксирует возраст бэкапа (RPO 24 ч) и длительность восстановления
#     (RTO 4 ч): превышение RTO помечается в отчёте, но не отменяет успех.
#
# Запуск вручную или еженедельным cron (см. docs/restore-runbook.md):
#   30 4 * * 1 root cd /srv/uyut && \
#     BACKUP_DIR=/mnt/backups/uyut \
#     BACKUP_ENCRYPTION_KEY_FILE=/etc/uyut/backup.key \
#     ./deploy/restore.sh >>/var/log/uyut-restore.log 2>&1
#
# Настройки (env; BACKUP_* и POSTGRES_* читаются также из .env, как в
# backup.sh):
#   RESTORE_BACKUP_FILE      файл бэкапа; аргумент $1 важнее
#   RESTORE_MAX_AGE_HOURS    24; 0 — без ограничения (восстановление старого
#                            бэкапа при инциденте), диапазон 0..876000.
#                            Читается только из env/cron, не из .env:
#                            ослабление проверки не должно закрепляться в
#                            общей конфигурации.
#   RESTORE_RTO_SECONDS      14400 (4 часа) — порог фиксации в отчёте,
#                            диапазон 1..31536000.
#   RESTORE_REPORT_FILE      $BACKUP_DIR/last-restore.json
#   RESTORE_HISTORY_FILE     $BACKUP_DIR/restore-history.jsonl
#   RESTORE_METRICS_FILE     $BACKUP_DIR/restore.prom
#   RESTORE_METRICS_MODE     600; для textfile collector — 644 и путь вне 700
#   RESTORE_DEBUG            0; 1 — печатать первые 80 строк stderr
#                            pg_restore/psql. Может содержать ПДн: только для
#                            ручного разбора, не для cron. Читается только из
#                            env/cron.
#
# Ошибка восстановления — блокирующий инцидент: ненулевой код возврата,
# status failed в отчёте и метрике. Разбор — по docs/restore-runbook.md.
set -Eeuo pipefail
umask 077

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"

ENV_FILE="${BACKUP_ENV_FILE:-$PROJECT_ROOT/.env}"
env_value() {
  local key="$1" default="${2:-}" value=""
  if [ -n "${!key:-}" ]; then
    printf '%s' "${!key}"
    return
  fi
  if [ -f "$ENV_FILE" ]; then
    value="$(sed -n "s/^${key}=//p" "$ENV_FILE" | tail -n 1 | tr -d '\r')"
    case "$value" in
      \"*\") value="${value#\"}"; value="${value%\"}" ;;
      \'*\') value="${value#\'}"; value="${value%\'}" ;;
    esac
  fi
  printf '%s' "${value:-$default}"
}

COMPOSE_FILE="$(env_value BACKUP_COMPOSE_FILE docker-compose.yml)"
COMPOSE_PROJECT="$(env_value BACKUP_COMPOSE_PROJECT '')"
PG_SERVICE="$(env_value BACKUP_PG_SERVICE db)"
BACKUP_DIR="$(env_value BACKUP_DIR "$PROJECT_ROOT/backups")"
KEY_FILE="$(env_value BACKUP_ENCRYPTION_KEY_FILE "$PROJECT_ROOT/deploy/backup.key")"
MAX_AGE_HOURS="${RESTORE_MAX_AGE_HOURS:-24}"
RTO_SECONDS="$(env_value RESTORE_RTO_SECONDS 14400)"
REPORT_FILE="$(env_value RESTORE_REPORT_FILE "$BACKUP_DIR/last-restore.json")"
HISTORY_FILE="$(env_value RESTORE_HISTORY_FILE "$BACKUP_DIR/restore-history.jsonl")"
METRICS_FILE="$(env_value RESTORE_METRICS_FILE "$BACKUP_DIR/restore.prom")"
METRICS_MODE="$(env_value RESTORE_METRICS_MODE 600)"
PREFIX="uyut"

LOCK_FILE="$BACKUP_DIR/.restore.lock"

# Каталог нужен до проверок: отчёт об ошибке конфигурации обязан записаться,
# даже если каталога ещё нет (как в backup.sh).
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }
now_epoch() { date +%s; }
file_sha256() { sha256sum "$1" | awk '{print $1}'; }

json_escape() {
  local value="${1-}"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  value="${value//$'\n'/\\n}"
  value="${value//$'\r'/\\r}"
  value="${value//$'\t'/\\t}"
  printf '%s' "$value"
}

trim_leading_zeros() {
  local value="$1"
  value="${value#"${value%%[!0]*}"}"
  printf '%s' "${value:-0}"
}

# stderr pg_restore/psql может содержать значения строк (ПДн), поэтому в общий
# лог попадает только безопасный технический фрагмент. Первые 80 строк — лишь
# при RESTORE_DEBUG=1 (ручной разбор, не cron).
log_restore_stderr() {
  local file="$1" label="$2" safe
  [ -s "$file" ] || return 0
  if [ "${RESTORE_DEBUG:-0}" = "1" ]; then
    echo "restore: $label — первые 80 строк stderr (RESTORE_DEBUG=1):" >&2
    sed -n '1,80p' "$file" >&2 || true
    return 0
  fi
  safe="$(restore_safe_stderr "$file")"
  if [ -n "$safe" ]; then
    printf 'restore: %s — безопасный фрагмент stderr:\n%s\n' "$label" "$safe" >&2
  else
    echo "restore: $label — ошибка без безопасного текста (stderr: RESTORE_DEBUG=1)." >&2
  fi
}

compose() {
  local args=(-f "$COMPOSE_FILE")
  if [ -n "$COMPOSE_PROJECT" ]; then
    args+=(-p "$COMPOSE_PROJECT")
  fi
  docker compose "${args[@]}" "$@"
}

decrypt_stream() {
  openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass "file:$KEY_FILE"
}

# Временная БД живёт только внутри контейнера db; имя генерируется скриптом
# и не может совпасть с рабочей или тестовой БД.
RESTORE_DB="${PREFIX}_restore_$(date -u +%Y%m%dT%H%M%SZ)_$$"
DB_CREATED=0
DB_DROPPED=0
TMP_DIR=""

drop_temp_db() {
  compose exec -T "$PG_SERVICE" sh -c \
    'dropdb --username="$POSTGRES_USER" --no-password --force "$1"' \
    _ "$RESTORE_DB" >/dev/null 2>&1
}

STARTED_AT="$(now_iso)"
START_EPOCH="$(now_epoch)"
FINISHED_AT="$STARTED_AT"
FINISHED_EPOCH="$START_EPOCH"
DURATION=0
ERROR_CODE="failed"
DONE=0
BACKUP_NAME=""
BACKUP_SHA=""
BACKUP_FINISHED_AT=""
BACKUP_AGE=0
RTO_OK=0
declare -A SMOKE=()
SMOKE_JSON="null"

smoke_json() {
  local keys=(schema_migrations requests request_status_history idempotency_keys
    consent_versions consent_versions_present retention_policy
    retention_policy_present retention_state retention_state_present audit_events
    outbox_events resources services last_request_number bookings_present)
  local out="{" first=1 key value
  for key in "${keys[@]}"; do
    value="${SMOKE[$key]:-}"
    case "$value" in
      ''|*[!0-9]*) value="null" ;;
    esac
    if [ "$first" = "1" ]; then first=0; else out+=", "; fi
    out+="\"$key\": $value"
  done
  if [ "${SMOKE[bookings_present]:-0}" = "1" ]; then
    value="${SMOKE[bookings]:-}"
    case "$value" in
      ''|*[!0-9]*) value="null" ;;
    esac
    out+=", \"bookings\": $value"
  fi
  printf '%s}' "$out"
}

# Отчёт атомарно; каждая попытка (успех и ошибка) дописывается в историю —
# это запись еженедельного restore-test и журнал инцидентов. ПДн нет:
# только имена файлов, счётчики, номер заявки и технические коды.
write_report() {
  local status="$1" exit_code="$2" error="$3"
  local error_json='null' sha_json='null' finished_json='null'
  # При ошибке конфигурации лимиты ещё не нормализованы: в JSON они не должны
  # попасть сырой строкой.
  local age_json="$MAX_AGE_HOURS" rto_json="$RTO_SECONDS"
  case "$age_json" in ''|*[!0-9]*) age_json="null" ;; esac
  case "$rto_json" in ''|*[!0-9]*) rto_json="null" ;; esac
  [ -n "$error" ] && error_json="\"$(json_escape "$error")\""
  [ -n "$BACKUP_SHA" ] && sha_json="\"$(json_escape "$BACKUP_SHA")\""
  [ -n "$BACKUP_FINISHED_AT" ] && finished_json="\"$(json_escape "$BACKUP_FINISHED_AT")\""
  local tmp="$REPORT_FILE.tmp.$$"
  {
    printf '{\n'
    printf '  "status": "%s",\n' "$status"
    printf '  "exit_code": %s,\n' "$exit_code"
    printf '  "error": %s,\n' "$error_json"
    printf '  "started_at": "%s",\n' "$STARTED_AT"
    printf '  "finished_at": "%s",\n' "$FINISHED_AT"
    printf '  "duration_seconds": %s,\n' "$DURATION"
    printf '  "backup_file": "%s",\n' "$(json_escape "$BACKUP_NAME")"
    printf '  "backup_sha256": %s,\n' "$sha_json"
    printf '  "backup_finished_at": %s,\n' "$finished_json"
    printf '  "backup_age_seconds": %s,\n' "$BACKUP_AGE"
    printf '  "max_age_hours": %s,\n' "$age_json"
    printf '  "rto_limit_seconds": %s,\n' "$rto_json"
    printf '  "rto_ok": %s,\n' "$RTO_OK"
    printf '  "restore_db": "%s",\n' "$(json_escape "$RESTORE_DB")"
    printf '  "restore_db_dropped": %s,\n' "$DB_DROPPED"
    printf '  "smoke": %s\n' "$SMOKE_JSON"
    printf '}\n'
  } > "$tmp"
  mv -f "$tmp" "$REPORT_FILE"
  # История — одна строка JSON на запуск: журнал еженедельного restore-test.
  # Одним append'ом, чтобы параллельные записи не перемежались.
  printf '%s\n' "$(tr -d '\n' < "$REPORT_FILE")" >> "$HISTORY_FILE"
}

write_metrics() {
  local success="$1" exit_code="$2"
  local tmp="$METRICS_FILE.tmp.$$"
  {
    printf '# HELP uyut_restore_last_run_success 1 — последнее восстановление успешно, 0 — ошибка.\n'
    printf '# TYPE uyut_restore_last_run_success gauge\n'
    printf 'uyut_restore_last_run_success %s\n' "$success"
    printf '# HELP uyut_restore_last_run_timestamp_seconds Время последнего запуска восстановления.\n'
    printf '# TYPE uyut_restore_last_run_timestamp_seconds gauge\n'
    printf 'uyut_restore_last_run_timestamp_seconds %s\n' "$FINISHED_EPOCH"
    printf '# HELP uyut_restore_last_duration_seconds Длительность последнего восстановления.\n'
    printf '# TYPE uyut_restore_last_duration_seconds gauge\n'
    printf 'uyut_restore_last_duration_seconds %s\n' "$DURATION"
    printf '# HELP uyut_restore_last_exit_code Код возврата последнего запуска.\n'
    printf '# TYPE uyut_restore_last_exit_code gauge\n'
    printf 'uyut_restore_last_exit_code %s\n' "$exit_code"
    printf '# HELP uyut_restore_backup_age_seconds Возраст восстановленного бэкапа на момент запуска.\n'
    printf '# TYPE uyut_restore_backup_age_seconds gauge\n'
    printf 'uyut_restore_backup_age_seconds %s\n' "$BACKUP_AGE"
  } > "$tmp"
  mv -f "$tmp" "$METRICS_FILE"
  chmod "$METRICS_MODE" "$METRICS_FILE"
}

finish_timing() {
  FINISHED_AT="$(now_iso)"
  FINISHED_EPOCH="$(now_epoch)"
  DURATION=$(( FINISHED_EPOCH - START_EPOCH ))
  [ "$DURATION" -lt 0 ] && DURATION=0
  RTO_OK=0
  case "$RTO_SECONDS" in
    ''|*[!0-9]*) ;;
    *) if [ "$DURATION" -le "$RTO_SECONDS" ]; then RTO_OK=1; fi ;;
  esac
}

on_error() {
  local code=$?
  [ "$DONE" = "1" ] && return 0
  finish_timing
  if [ "$DB_CREATED" = "1" ] && [ "$DB_DROPPED" != "1" ]; then
    if drop_temp_db; then
      DB_DROPPED=1
    else
      echo "restore: ВНИМАНИЕ: временная БД $RESTORE_DB не удалена; удалите вручную:" >&2
      echo "restore:   cd $PROJECT_ROOT && docker compose exec $PG_SERVICE sh -c 'dropdb -U \"\$POSTGRES_USER\" --force $RESTORE_DB'" >&2
    fi
  fi
  if [ -n "$TMP_DIR" ]; then rm -rf -- "$TMP_DIR" || true; fi
  write_report "failed" "$code" "$ERROR_CODE" || true
  if ! write_metrics 0 "$code"; then
    # Не оставляем старую success-метрику: иначе алерт молчит. Если каталог
    # неwritable, удалить файл не получится (TD-043).
    rm -f -- "$METRICS_FILE" || true
  fi
  echo "restore: FAILED code=$code error=$ERROR_CODE duration=${DURATION}s" >&2
}
trap on_error EXIT

# Фильтр stderr нужен только после установки trap: при отсутствии файла
# отчёт об ошибке всё равно должен записаться.
if ! . "$PROJECT_ROOT/deploy/lib/restore-stderr.sh"; then
  ERROR_CODE="missing_lib"
  echo "restore: нет $PROJECT_ROOT/deploy/lib/restore-stderr.sh." >&2
  exit 1
fi

case "$MAX_AGE_HOURS" in
  ''|*[!0-9]*)
    ERROR_CODE="bad_age_limit"
    echo "restore: RESTORE_MAX_AGE_HOURS должен быть целым числом ≥ 0 (0 — без ограничения)." >&2
    exit 1
    ;;
esac
MAX_AGE_HOURS="$(trim_leading_zeros "$MAX_AGE_HOURS")"
if [ "${#MAX_AGE_HOURS}" -gt 6 ] || [ "$MAX_AGE_HOURS" -gt 876000 ]; then
  ERROR_CODE="bad_age_limit"
  echo "restore: RESTORE_MAX_AGE_HOURS вне диапазона 0..876000 (100 лет)." >&2
  exit 1
fi
case "$RTO_SECONDS" in
  ''|*[!0-9]*)
    ERROR_CODE="bad_rto"
    echo "restore: RESTORE_RTO_SECONDS должен быть целым числом ≥ 1." >&2
    exit 1
    ;;
esac
RTO_SECONDS="$(trim_leading_zeros "$RTO_SECONDS")"
if [ "${#RTO_SECONDS}" -gt 8 ] || [ "$RTO_SECONDS" -gt 31536000 ]; then
  ERROR_CODE="bad_rto"
  echo "restore: RESTORE_RTO_SECONDS вне диапазона 1..31536000 (1 год)." >&2
  exit 1
fi
if [ "$RTO_SECONDS" -lt 1 ]; then
  ERROR_CODE="bad_rto"
  echo "restore: RESTORE_RTO_SECONDS должен быть целым числом ≥ 1." >&2
  exit 1
fi

for tool in flock openssl docker find stat sha256sum awk grep sed head tail mktemp tr sort; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    ERROR_CODE="missing_tool"
    echo "restore: не найдена команда $tool." >&2
    exit 1
  fi
done

if [ ! -f "$KEY_FILE" ] || [ ! -s "$KEY_FILE" ]; then
  ERROR_CODE="missing_key"
  echo "restore: нет ключа шифрования $KEY_FILE." >&2
  exit 1
fi
KEY_FIRST_LINE="$(head -n 1 "$KEY_FILE" | tr -d '\r')"
KEY_ENTROPY="$(printf '%s' "$KEY_FIRST_LINE" | tr -d '[:space:]')"
if [ "${#KEY_ENTROPY}" -lt 32 ]; then
  ERROR_CODE="weak_key"
  echo "restore: ключ $KEY_FILE слишком короткий/пустой; нужна одна строка минимум из 32 символов." >&2
  exit 1
fi
if [ -n "$(tail -n +2 "$KEY_FILE" | tr -d '[:space:]' | tr -d '\r')" ]; then
  ERROR_CODE="key_format"
  echo "restore: ключ $KEY_FILE должен содержать ровно одну непустую строку." >&2
  exit 1
fi
if [ "$(stat -c '%u' "$KEY_FILE")" != "$(id -u)" ]; then
  ERROR_CODE="key_owner"
  echo "restore: ключ $KEY_FILE принадлежит не тому пользователю, от которого идёт запуск." >&2
  exit 1
fi
KEY_MODE="$(stat -c '%a' "$KEY_FILE")"
if [ "$(( 0$KEY_MODE & 8#077 ))" -ne 0 ]; then
  ERROR_CODE="key_permissions"
  echo "restore: ключ $KEY_FILE доступен группе/остальным (режим $KEY_MODE); нужен 600." >&2
  exit 1
fi

# Выбор бэкапа: аргумент, RESTORE_BACKUP_FILE или самый свежий по mtime.
BACKUP_FILE="${1:-${RESTORE_BACKUP_FILE:-}}"
if [ -z "$BACKUP_FILE" ]; then
  # awk вместо head: не обрывает sort по SIGPIPE при большом каталоге.
  BACKUP_FILE="$(find "$BACKUP_DIR" -maxdepth 1 -type f -name "${PREFIX}-*.dump.enc" \
    -printf '%T@ %p\n' | sort -rn | awk 'NR == 1 { sub(/^[^ ]+ /, ""); print }')"
fi
if [ -z "$BACKUP_FILE" ] || [ ! -f "$BACKUP_FILE" ]; then
  ERROR_CODE="no_backup"
  echo "restore: бэкап не найден (${BACKUP_FILE:-$BACKUP_DIR})." >&2
  exit 1
fi
BACKUP_NAME="$(basename "$BACKUP_FILE")"
META_FILE="$BACKUP_FILE.json"
if [ ! -f "$META_FILE" ]; then
  ERROR_CODE="missing_meta"
  echo "restore: нет метаданных $META_FILE; сверка sha256 невозможна." >&2
  exit 1
fi

BACKUP_SHA="$(file_sha256 "$BACKUP_FILE")"
META_SHA="$(sed -n 's/.*"sha256": "\([a-f0-9]\{64\}\)".*/\1/p' "$META_FILE" | head -n 1)"
if [ -z "$META_SHA" ]; then
  ERROR_CODE="bad_meta"
  echo "restore: в метаданных $META_FILE нет корректного sha256." >&2
  exit 1
fi
if [ "$BACKUP_SHA" != "$META_SHA" ]; then
  ERROR_CODE="sha_mismatch"
  echo "restore: sha256 файла не совпадает с метаданными; бэкап повреждён." >&2
  exit 1
fi

BACKUP_FINISHED_AT="$(sed -n 's/.*"finished_at": "\([^"]*\)".*/\1/p' "$META_FILE" | head -n 1)"
BACKUP_EPOCH=""
if [ -n "$BACKUP_FINISHED_AT" ]; then
  BACKUP_EPOCH="$(date -u -d "$BACKUP_FINISHED_AT" +%s 2>/dev/null || true)"
fi
if [ -z "$BACKUP_EPOCH" ]; then
  BACKUP_FINISHED_AT=""
  BACKUP_EPOCH="$(stat -c '%Y' "$BACKUP_FILE")"
fi
BACKUP_AGE=$(( START_EPOCH - BACKUP_EPOCH ))
[ "$BACKUP_AGE" -lt 0 ] && BACKUP_AGE=0
if [ "$MAX_AGE_HOURS" -gt 0 ] && [ "$BACKUP_AGE" -gt "$(( MAX_AGE_HOURS * 3600 ))" ]; then
  ERROR_CODE="stale_backup"
  echo "restore: бэкап старше ${MAX_AGE_HOURS} ч (возраст ${BACKUP_AGE}s). Для инцидента задайте RESTORE_MAX_AGE_HOURS=0." >&2
  exit 1
fi

# Блокировка от параллельного восстановления: два restore не должны делить
# контейнер и каталог. Не ждём, как в backup.sh.
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  trap - EXIT
  echo "restore: уже выполняется (lock $LOCK_FILE), пропуск." >&2
  exit 75
fi

# Остатки прерванного запуска (SIGKILL/сбой питания): EXIT-trap не сработал,
# расшифрованный дамп (ПДн) и временная БД могли остаться. Lock гарантирует,
# что параллельного восстановления нет, поэтому чистим только свой префикс.
find "$BACKUP_DIR" -maxdepth 1 -type d -name '.restore-*' -exec rm -rf {} + 2>/dev/null || true
LEFTOVER_DBS="$(printf "SELECT datname FROM pg_database WHERE datname LIKE 'uyut_restore_%%';\n" \
  | compose exec -T "$PG_SERVICE" sh -c 'psql -U "$POSTGRES_USER" -d postgres -tA' 2>/dev/null || true)"
for old_db in $LEFTOVER_DBS; do
  case "$old_db" in
    uyut_restore_*)
      compose exec -T "$PG_SERVICE" sh -c \
        'dropdb -U "$POSTGRES_USER" --no-password --force "$1"' _ "$old_db" >/dev/null 2>&1 || true
      echo "restore: удалена временная БД прерванного запуска: $old_db" >&2
      ;;
  esac
done

echo "restore: start file=$BACKUP_NAME age=${BACKUP_AGE}s db=$RESTORE_DB"

# Расшифровка во временный каталог 700 внутри BACKUP_DIR: расшифрованный дамп
# содержит ПДн и не должен пережить запуск.
TMP_DIR="$(mktemp -d "$BACKUP_DIR/.restore-XXXXXX")"
PLAIN_DUMP="$TMP_DIR/restore.dump"
if ! decrypt_stream < "$BACKUP_FILE" > "$PLAIN_DUMP"; then
  ERROR_CODE="decrypt"
  echo "restore: не удалось расшифровать бэкап (неверный ключ или повреждение)." >&2
  exit 1
fi
# Оглавление архива не содержит значений строк, поэтому stderr не фильтруем:
# ошибки Docker и формата архива важны для диагностики.
if ! compose exec -T "$PG_SERVICE" pg_restore --list < "$PLAIN_DUMP" >/dev/null; then
  ERROR_CODE="verify"
  echo "restore: расшифрованный архив не читается pg_restore." >&2
  exit 1
fi

if ! compose exec -T "$PG_SERVICE" sh -c \
  'createdb --username="$POSTGRES_USER" --no-password "$1"' _ "$RESTORE_DB"; then
  ERROR_CODE="create_db"
  echo "restore: не удалось создать временную БД $RESTORE_DB." >&2
  exit 1
fi
DB_CREATED=1

# --exit-on-error: любая ошибка восстановления валит запуск, а не оставляет
# половину схемы. --no-owner/--no-acl: временная БД принадлежит тому же
# пользователю контейнера, права прод-БД не переносятся.
if ! compose exec -T "$PG_SERVICE" sh -c \
  'PGPASSWORD="${POSTGRES_PASSWORD:-}" exec pg_restore \
    --username="$POSTGRES_USER" --dbname="$1" --no-password \
    --exit-on-error --no-owner --no-acl' _ "$RESTORE_DB" \
    < "$PLAIN_DUMP" 2>"$TMP_DIR/restore.err"; then
  ERROR_CODE="restore"
  log_restore_stderr "$TMP_DIR/restore.err" "pg_restore"
  echo "restore: pg_restore завершился с ошибкой." >&2
  exit 1
fi

# Smoke: миграции применены, ключевые таблицы читаются. Только счётчики и
# номер заявки — имён, контактов, комментариев и payload в выводе нет.
SMOKE_SQL="
SELECT 'schema_migrations', count(*) FROM schema_migrations;
SELECT 'requests', count(*) FROM requests;
SELECT 'request_status_history', count(*) FROM request_status_history;
SELECT 'idempotency_keys', count(*) FROM idempotency_keys;
-- consent_versions появился в 0009: старые бэкапы его не содержат, поэтому
-- сначала проверяем наличие, а count читаем отдельно (см. ниже).
SELECT 'consent_versions_present', (to_regclass('public.consent_versions') IS NOT NULL)::int;
SELECT 'retention_policy_present', (to_regclass('public.retention_policy') IS NOT NULL)::int;
SELECT 'retention_state_present', (to_regclass('public.retention_state') IS NOT NULL)::int;
SELECT 'audit_events', count(*) FROM audit_events;
SELECT 'outbox_events', count(*) FROM outbox_events;
SELECT 'resources', count(*) FROM resources;
SELECT 'services', count(*) FROM services;
SELECT 'last_request_number', coalesce(max(number), 0) FROM requests;
SELECT 'bookings_present', (to_regclass('public.bookings') IS NOT NULL)::int;
"
SMOKE_OUTPUT="$(printf '%s\n' "$SMOKE_SQL" | compose exec -T "$PG_SERVICE" sh -c \
  'PGPASSWORD="${POSTGRES_PASSWORD:-}" exec psql \
    --username="$POSTGRES_USER" --dbname="$1" --no-password \
    -v ON_ERROR_STOP=1 -tA' _ "$RESTORE_DB" 2>"$TMP_DIR/smoke.err")" || {
  ERROR_CODE="smoke"
  log_restore_stderr "$TMP_DIR/smoke.err" "smoke psql"
  echo "restore: smoke-запросы не прошли (схема не восстановлена?)." >&2
  exit 1
}
while IFS='|' read -r key value; do
  [ -n "$key" ] && SMOKE["$key"]="$value"
done <<< "$SMOKE_OUTPUT"
if [ "${SMOKE[bookings_present]:-0}" = "1" ]; then
  SMOKE[bookings]="$(printf "SELECT count(*) FROM bookings;\n" | compose exec -T "$PG_SERVICE" sh -c \
    'PGPASSWORD="${POSTGRES_PASSWORD:-}" exec psql \
      --username="$POSTGRES_USER" --dbname="$1" --no-password \
      -v ON_ERROR_STOP=1 -tA' _ "$RESTORE_DB" 2>"$TMP_DIR/smoke.err")" || {
    ERROR_CODE="smoke"
    log_restore_stderr "$TMP_DIR/smoke.err" "smoke psql"
    exit 1
  }
fi
if [ "${SMOKE[consent_versions_present]:-0}" = "1" ]; then
  SMOKE[consent_versions]="$(printf "SELECT count(*) FROM consent_versions;\n" | compose exec -T "$PG_SERVICE" sh -c \
    'PGPASSWORD="${POSTGRES_PASSWORD:-}" exec psql \
      --username="$POSTGRES_USER" --dbname="$1" --no-password \
      -v ON_ERROR_STOP=1 -tA' _ "$RESTORE_DB" 2>"$TMP_DIR/smoke.err")" || {
    ERROR_CODE="smoke"
    log_restore_stderr "$TMP_DIR/smoke.err" "smoke psql"
    exit 1
  }
  if [ "${SMOKE[consent_versions]:-0}" -lt 1 ]; then
    ERROR_CODE="smoke"
    echo "restore: consent_versions пуст — приём заявок не сможет сохранить версию согласия." >&2
    exit 1
  fi
fi
if [ "${SMOKE[retention_policy_present]:-0}" = "1" ]; then
  SMOKE[retention_policy]="$(printf "SELECT count(*) FROM retention_policy;\n" | compose exec -T "$PG_SERVICE" sh -c \
    'PGPASSWORD="${POSTGRES_PASSWORD:-}" exec psql \
      --username="$POSTGRES_USER" --dbname="$1" --no-password \
      -v ON_ERROR_STOP=1 -tA' _ "$RESTORE_DB" 2>"$TMP_DIR/smoke.err")" || {
    ERROR_CODE="smoke"
    log_restore_stderr "$TMP_DIR/smoke.err" "smoke psql"
    exit 1
  }
  if [ "${SMOKE[retention_policy]:-0}" -lt 1 ]; then
    ERROR_CODE="smoke"
    echo "restore: retention_policy пуст — retention-джоба не сможет работать." >&2
    exit 1
  fi
fi
if [ "${SMOKE[retention_state_present]:-0}" = "1" ]; then
  SMOKE[retention_state]="$(printf "SELECT count(*) FROM retention_state;\n" | compose exec -T "$PG_SERVICE" sh -c \
    'PGPASSWORD="${POSTGRES_PASSWORD:-}" exec psql \
      --username="$POSTGRES_USER" --dbname="$1" --no-password \
      -v ON_ERROR_STOP=1 -tA' _ "$RESTORE_DB" 2>"$TMP_DIR/smoke.err")" || {
    ERROR_CODE="smoke"
    log_restore_stderr "$TMP_DIR/smoke.err" "smoke psql"
    exit 1
  }
fi
if [ "${SMOKE[schema_migrations]:-0}" -lt 1 ]; then
  ERROR_CODE="smoke"
  echo "restore: schema_migrations пуста — дамп без миграций." >&2
  exit 1
fi
SMOKE_JSON="$(smoke_json)"

# Временная БД удаляется сразу после проверки: данные не покидают VDS и не
# остаются вторым экземпляром ПДн.
if ! drop_temp_db; then
  ERROR_CODE="cleanup"
  echo "restore: не удалось удалить временную БД $RESTORE_DB." >&2
  exit 1
fi
DB_DROPPED=1
rm -rf -- "$TMP_DIR"
TMP_DIR=""

finish_timing
# Сначала метрика, потом отчёт с историей: если метрика не запишется, EXIT-trap
# добавит ровно одну строку failed, а не вторую запись после уже записанного ok.
if ! write_metrics 1 0; then
  # Не оставляем старую success-метрику: иначе алерт молчит (TD-043).
  rm -f -- "$METRICS_FILE" || true
  ERROR_CODE="metrics"
  exit 1
fi
if ! write_report "ok" 0 ""; then
  ERROR_CODE="report"
  exit 1
fi

DONE=1
trap - EXIT
echo "restore: ok file=$BACKUP_NAME age=${BACKUP_AGE}s duration=${DURATION}s rto_ok=$RTO_OK requests=${SMOKE[requests]} outbox=${SMOKE[outbox_events]} consent=${SMOKE[consent_versions]:-none} retention=${SMOKE[retention_policy]:-none} db=$RESTORE_DB (удалена)"
exit 0