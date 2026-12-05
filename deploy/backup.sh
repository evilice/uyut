#!/usr/bin/env bash
# Ежедневный бэкап PostgreSQL (US-23/T-01).
#
# Что делает:
#   - pg_dump из контейнера db (локальное подключение, без пароля в командной
#     строке и без опубликованного порта) в custom-формате со сжатием;
#   - шифрует поток AES-256-CBC (OpenSSL, PBKDF2) ключом из файла;
#   - проверяет, что зашифрованный архив расшифровывается и читается
#     pg_restore --list;
#   - пишет метаданные (дата, размер, статус, длительность, sha256);
#   - удаляет бэкапы старше BACKUP_RETENTION_DAYS (по умолчанию 30 дней);
#   - не запускается параллельно (flock);
#   - при ошибке возвращает ненулевой код и обновляет last-status.json и
#     backup.prom (Prometheus textfile для US-23/T-04).
#
# Запуск по cron (см. docs/deploy.md):
#   17 3 * * * root cd /srv/uyut && \
#     BACKUP_DIR=/mnt/backups/uyut \
#     BACKUP_ENCRYPTION_KEY_FILE=/etc/uyut/backup.key \
#     ./deploy/backup.sh >>/var/log/uyut-backup.log 2>&1
#
# Настройки (env, значения по умолчанию):
#   BACKUP_DIR                     ./backups — обязан быть на отдельном диске
#   BACKUP_RETENTION_DAYS          30 (строго целое ≥ 1, ведущие нули допустимы)
#   BACKUP_ENCRYPTION_KEY_FILE     ./deploy/backup.key (600, владелец — текущий,
#                                  ровно одна строка ≥ 32 символов)
#   BACKUP_METRICS_FILE            $BACKUP_DIR/backup.prom (Prometheus textfile)
#   BACKUP_METRICS_MODE            600; для textfile collector — 644 и путь вне 700
#   BACKUP_ALLOW_SAME_DEVICE       0 — падать; читается только из env/cron, не из .env
#   BACKUP_ALLOW_UNKNOWN_DB_DEVICE 0 — падать, если диск данных PostgreSQL не определён
#                                  (только env/cron; для локальной проверки)
#   BACKUP_COMPOSE_FILE            docker-compose.yml
#   BACKUP_COMPOSE_PROJECT         (пусто — имя проекта compose по каталогу)
#   BACKUP_PG_SERVICE              db
#   BACKUP_ENV_FILE                .env — откуда берутся BACKUP_* и
#                                  POSTGRES_DB/USER, если не заданы в env
#
# POSTGRES_DB/USER/PASSWORD для дампа берутся из env контейнера db, а не из
# аргументов на хосте. Переменные BACKUP_POSTGRES_DB/USER не используются.
#
# Бэкапы и ключ не должны попадать в git: см. .gitignore. Отказ всего VDS
# теряет и прод, и бэкап — принятый риск (RPO 24 ч/RTO 4 ч только для
# логических сбоев и порчи данных).
set -Eeuo pipefail
umask 077

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"

# Читаем .env точечно: source здесь опасен и раскрыл бы секреты. env_value
# даёт BACKUP_* и POSTGRES_DB/USER (последние — для строки лога); сам pg_dump
# берёт POSTGRES_* из env контейнера.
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
PG_DB="$(env_value POSTGRES_DB uyut)"
PG_USER="$(env_value POSTGRES_USER uyut)"
BACKUP_DIR="$(env_value BACKUP_DIR "$PROJECT_ROOT/backups")"
# Флаг ослабляет защиту от бэкапа на диске БД. Держим его вне общего .env:
# локальная настройка не должна уехать в production-cron.
ALLOW_SAME_DEVICE="${BACKUP_ALLOW_SAME_DEVICE:-0}"
ALLOW_UNKNOWN_DB_DEVICE="${BACKUP_ALLOW_UNKNOWN_DB_DEVICE:-0}"
RETENTION_DAYS="$(env_value BACKUP_RETENTION_DAYS 30)"
KEY_FILE="$(env_value BACKUP_ENCRYPTION_KEY_FILE "$PROJECT_ROOT/deploy/backup.key")"
METRICS_FILE="$(env_value BACKUP_METRICS_FILE "$BACKUP_DIR/backup.prom")"
METRICS_MODE="$(env_value BACKUP_METRICS_MODE 600)"
PREFIX="uyut"

LOCK_FILE="$BACKUP_DIR/.backup.lock"
STATE_FILE="$BACKUP_DIR/last-status.json"
LAST_SUCCESS_FILE="$BACKUP_DIR/last-success.epoch"

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }
now_epoch() { date +%s; }
file_size() { wc -c < "$1" | tr -d ' '; }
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

# Запись JSON атомарно: читатель не увидит половину файла.
write_summary() {
  local target="$1" status="$2" exit_code="$3" error="$4"
  local started="$5" finished="$6" duration="$7" size="$8" sha="$9" name="${10}"
  local tmp="$target.tmp.$$"
  local error_json='null' sha_json='null' name_json='null'
  [ -n "$error" ] && error_json="\"$(json_escape "$error")\""
  [ -n "$sha" ] && sha_json="\"$(json_escape "$sha")\""
  [ -n "$name" ] && name_json="\"$(json_escape "$name")\""
  {
    printf '{\n'
    printf '  "status": "%s",\n' "$status"
    printf '  "exit_code": %s,\n' "$exit_code"
    printf '  "error": %s,\n' "$error_json"
    printf '  "started_at": "%s",\n' "$started"
    printf '  "finished_at": "%s",\n' "$finished"
    printf '  "duration_seconds": %s,\n' "$duration"
    printf '  "size_bytes": %s,\n' "$size"
    printf '  "sha256": %s,\n' "$sha_json"
    printf '  "file": %s\n' "$name_json"
    printf '}\n'
  } > "$tmp"
  mv -f "$tmp" "$target"
}

# Prometheus textfile: T-04/алерты читают backup.prom, не разбирая лог.
# Последний аргумент — явное время успеха (при успешном запуске), иначе
# читается last-success.epoch. Алерт по возрасту лучше строить по timestamp:
# этот файл может не обновиться при заполненном диске.
write_metrics() {
  local success="$1" exit_code="$2" duration="$3" size="$4" finished_epoch="$5"
  local last_success="${6:-}" age=0
  if [ -z "$last_success" ]; then
    last_success=0
    if [ -s "$LAST_SUCCESS_FILE" ]; then
      last_success="$(cat "$LAST_SUCCESS_FILE")"
    fi
    case "$last_success" in
      ''|*[!0-9]*) last_success=0 ;;
    esac
  fi
  if [ "$last_success" -gt 0 ]; then
    age=$(( finished_epoch - last_success ))
    [ "$age" -lt 0 ] && age=0
  fi
  local tmp="$METRICS_FILE.tmp.$$"
  {
    printf '# HELP uyut_backup_last_run_success 1 — последний запуск успешен, 0 — ошибка.\n'
    printf '# TYPE uyut_backup_last_run_success gauge\n'
    printf 'uyut_backup_last_run_success %s\n' "$success"
    printf '# HELP uyut_backup_last_run_timestamp_seconds Время последнего запуска.\n'
    printf '# TYPE uyut_backup_last_run_timestamp_seconds gauge\n'
    printf 'uyut_backup_last_run_timestamp_seconds %s\n' "$finished_epoch"
    printf '# HELP uyut_backup_last_duration_seconds Длительность последнего запуска.\n'
    printf '# TYPE uyut_backup_last_duration_seconds gauge\n'
    printf 'uyut_backup_last_duration_seconds %s\n' "$duration"
    printf '# HELP uyut_backup_last_size_bytes Размер последнего зашифрованного дампа.\n'
    printf '# TYPE uyut_backup_last_size_bytes gauge\n'
    printf 'uyut_backup_last_size_bytes %s\n' "$size"
    printf '# HELP uyut_backup_last_exit_code Код возврата последнего запуска.\n'
    printf '# TYPE uyut_backup_last_exit_code gauge\n'
    printf 'uyut_backup_last_exit_code %s\n' "$exit_code"
    printf '# HELP uyut_backup_last_success_timestamp_seconds Время последнего успешного бэкапа (0 — ещё не было).\n'
    printf '# TYPE uyut_backup_last_success_timestamp_seconds gauge\n'
    printf 'uyut_backup_last_success_timestamp_seconds %s\n' "$last_success"
    printf '# HELP uyut_backup_last_success_age_seconds Возраст успешного бэкапа на момент запуска.\n'
    printf '# TYPE uyut_backup_last_success_age_seconds gauge\n'
    printf 'uyut_backup_last_success_age_seconds %s\n' "$age"
  } > "$tmp"
  mv -f "$tmp" "$METRICS_FILE"
  chmod "$METRICS_MODE" "$METRICS_FILE"
}

compose() {
  local args=(-f "$COMPOSE_FILE")
  if [ -n "$COMPOSE_PROJECT" ]; then
    args+=(-p "$COMPOSE_PROJECT")
  fi
  docker compose "${args[@]}" "$@"
}

# Устройство, на котором лежат данные PostgreSQL. Для named volume — host-путь
# из docker inspect; для контейнера без volume — upperdir Docker; иначе —
# DockerRootDir. Нужно, чтобы бэкап не оказался на диске БД, даже если проект
# лежит на другом диске.
db_data_device() {
  local cid source device=""
  cid="$(compose ps -q "$PG_SERVICE" 2>/dev/null || true)"
  if [ -n "$cid" ]; then
    source="$(docker inspect --format \
      '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Source}}{{end}}{{end}}' \
      "$cid" 2>/dev/null || true)"
    if [ -z "$source" ]; then
      source="$(docker inspect --format '{{.GraphDriver.Data.UpperDir}}' \
        "$cid" 2>/dev/null || true)"
    fi
    if [ -n "$source" ] && [ -e "$source" ]; then
      device="$(stat -c '%d' "$source" 2>/dev/null || true)"
    fi
  fi
  if [ -z "$device" ]; then
    source="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
    if [ -n "$source" ] && [ -e "$source" ]; then
      device="$(stat -c '%d' "$source" 2>/dev/null || true)"
    fi
  fi
  printf '%s' "$device"
}

pg_dump_stream() {
  # POSTGRES_* уже есть в env контейнера db. Пароль и строка подключения не
  # попадают в аргументы docker compose на хосте и в его ps.
  compose exec -T "$PG_SERVICE" sh -c '
    PGPASSWORD="${POSTGRES_PASSWORD:-}" exec pg_dump \
      --username="$POSTGRES_USER" \
      --dbname="$POSTGRES_DB" \
      --format=custom \
      --compress=9 \
      --no-password \
      --lock-wait-timeout=60s
  '
}

# Ключ передаётся только через файл: в ps/логах его нет.
encrypt_stream() {
  openssl enc -aes-256-cbc -salt -pbkdf2 -iter 200000 -pass "file:$KEY_FILE"
}

decrypt_stream() {
  openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass "file:$KEY_FILE"
}

STARTED_AT="$(now_iso)"
START_EPOCH="$(now_epoch)"
FINISHED_AT="$STARTED_AT"
FINISHED_EPOCH="$START_EPOCH"
DURATION=0
TMP_FILE=""
ERROR_CODE="failed"
DONE=0

on_error() {
  local code=$?
  [ "$DONE" = "1" ] && return 0
  FINISHED_AT="$(now_iso)"
  FINISHED_EPOCH="$(now_epoch)"
  DURATION=$(( FINISHED_EPOCH - START_EPOCH ))
  [ "$DURATION" -lt 0 ] && DURATION=0
  if [ -n "$TMP_FILE" ]; then rm -f -- "$TMP_FILE" || true; fi
  write_summary "$STATE_FILE" "failed" "$code" "$ERROR_CODE" \
    "$STARTED_AT" "$FINISHED_AT" "$DURATION" 0 "" "" || true
  write_metrics 0 "$code" "$DURATION" 0 "$FINISHED_EPOCH" || true
  echo "backup: FAILED code=$code error=$ERROR_CODE duration=${DURATION}s" >&2
}
trap on_error EXIT

case "$RETENTION_DAYS" in
  ''|*[!0-9]*)
    ERROR_CODE="bad_retention"
    echo "backup: BACKUP_RETENTION_DAYS должен быть целым числом ≥ 1." >&2
    exit 1
    ;;
esac
# 10# — чтобы 030 не стало восьмеричным 24, а 08 не падало на арифметике.
RETENTION_DAYS=$(( 10#$RETENTION_DAYS ))
if [ "$RETENTION_DAYS" -lt 1 ]; then
  ERROR_CODE="bad_retention"
  echo "backup: BACKUP_RETENTION_DAYS должен быть целым числом ≥ 1." >&2
  exit 1
fi

for tool in flock openssl docker find stat sha256sum awk sed head tail; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    ERROR_CODE="missing_tool"
    echo "backup: не найдена команда $tool." >&2
    exit 1
  fi
done

if [ ! -f "$KEY_FILE" ] || [ ! -s "$KEY_FILE" ]; then
  ERROR_CODE="missing_key"
  echo "backup: нет ключа шифрования $KEY_FILE." >&2
  echo "backup: создайте его: install -d -m 700 \"$(dirname "$KEY_FILE")\" && openssl rand -hex 32 > \"$KEY_FILE\" && chmod 600 \"$KEY_FILE\"" >&2
  exit 1
fi
# OpenSSL `-pass file:` читает только первую строку. Валидируем именно её:
# иначе файл с пустой первой строкой и длинным продолжением даёт пустой
# пароль при зелёном статусе. Лишние непустые строки запрещаем, чтобы не было
# двусмысленности.
KEY_FIRST_LINE="$(head -n 1 "$KEY_FILE" | tr -d '\r')"
KEY_ENTROPY="$(printf '%s' "$KEY_FIRST_LINE" | tr -d '[:space:]')"
if [ "${#KEY_ENTROPY}" -lt 32 ]; then
  ERROR_CODE="weak_key"
  echo "backup: ключ $KEY_FILE слишком короткий/пустой; нужна одна строка минимум из 32 символов (openssl rand -hex 32)." >&2
  exit 1
fi
if [ -n "$(tail -n +2 "$KEY_FILE" | tr -d '[:space:]' | tr -d '\r')" ]; then
  ERROR_CODE="key_format"
  echo "backup: ключ $KEY_FILE должен содержать ровно одну непустую строку." >&2
  exit 1
fi
if [ "$(stat -c '%u' "$KEY_FILE")" != "$(id -u)" ]; then
  ERROR_CODE="key_owner"
  echo "backup: ключ $KEY_FILE принадлежит не тому пользователю, от которого идёт запуск; нужен владелец $(id -un)." >&2
  exit 1
fi
KEY_MODE="$(stat -c '%a' "$KEY_FILE")"
if [ "$(( 0$KEY_MODE & 8#077 ))" -ne 0 ]; then
  ERROR_CODE="key_permissions"
  echo "backup: ключ $KEY_FILE доступен группе/остальным (режим $KEY_MODE); нужен 600." >&2
  exit 1
fi

# Бэкап на том же устройстве, что проект или данные PostgreSQL, не переживёт
# отказ диска и может заполнить ФС. Сравниваем с данными БД, а не только с
# каталогом репозитория: Docker data root/volume может быть на другом диске.
PROJECT_DEVICE="$(stat -c '%d' "$PROJECT_ROOT" 2>/dev/null || true)"
BACKUP_DEVICE="$(stat -c '%d' "$BACKUP_DIR" 2>/dev/null || true)"
if [ -z "$PROJECT_DEVICE" ] || [ -z "$BACKUP_DEVICE" ]; then
  ERROR_CODE="stat"
  echo "backup: не удалось определить устройство проекта или BACKUP_DIR." >&2
  exit 1
fi
DB_DEVICE="$(db_data_device)"
SAME_DEVICE=0
[ "$BACKUP_DEVICE" = "$PROJECT_DEVICE" ] && SAME_DEVICE=1
if [ -n "$DB_DEVICE" ] && [ "$BACKUP_DEVICE" = "$DB_DEVICE" ]; then
  SAME_DEVICE=1
fi
if [ "$SAME_DEVICE" = "1" ]; then
  if [ "$ALLOW_SAME_DEVICE" != "1" ]; then
    ERROR_CODE="same_device"
    echo "backup: BACKUP_DIR на том же устройстве, что проект или данные PostgreSQL; задайте отдельный диск или BACKUP_ALLOW_SAME_DEVICE=1 для локальной проверки." >&2
    exit 1
  fi
  echo "backup: ВНИМАНИЕ: BACKUP_DIR на том же устройстве, что проект/БД; отказ диска потеряет и прод, и бэкапы." >&2
elif [ -z "$DB_DEVICE" ]; then
  if [ "$ALLOW_UNKNOWN_DB_DEVICE" != "1" ]; then
    ERROR_CODE="db_device_unknown"
    echo "backup: не удалось определить устройство данных PostgreSQL; проверка отдельного диска не гарантирована. Задайте BACKUP_ALLOW_UNKNOWN_DB_DEVICE=1 только для локальной проверки." >&2
    exit 1
  fi
  echo "backup: ВНИМАНИЕ: устройство данных PostgreSQL не определено; проверен только диск проекта." >&2
fi

# Блокировка от параллельного запуска. Не ждём: второй cron-запуск должен
# быстро завершиться, а не копить процессы.
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  # Параллельный запуск — не ошибка бэкапа: не трогаем last-status/метрику.
  trap - EXIT
  echo "backup: уже выполняется (lock $LOCK_FILE), пропуск." >&2
  exit 75
fi

# Остатки прерванного запуска старше суток. Ошибка find не должна давать
# ложный успех: это тот же каталог, где считаются бэкапы.
if ! find "$BACKUP_DIR" -maxdepth 1 -type f -name ".${PREFIX}-*.partial" -mmin +1440 -delete; then
  ERROR_CODE="retention"
  exit 1
fi

BASE="${PREFIX}-$(date -u +%Y%m%dT%H%M%SZ)-$$"
FINAL="$BACKUP_DIR/$BASE.dump.enc"
META="$FINAL.json"
TMP_FILE="$BACKUP_DIR/.$BASE.partial"

echo "backup: start db=$PG_DB service=$PG_SERVICE dir=$BACKUP_DIR"

# pg_dump → шифрование. pipefail: ошибка любого конца валит запуск.
if ! pg_dump_stream | encrypt_stream > "$TMP_FILE"; then
  ERROR_CODE="dump"
  exit 1
fi

SIZE="$(file_size "$TMP_FILE")"
if [ "$SIZE" -le 0 ]; then
  ERROR_CODE="empty_dump"
  exit 1
fi

# Проверяем не только размер, но и то, что архив расшифровывается и читается
# pg_restore. Ключ не покидает VDS.
if ! decrypt_stream < "$TMP_FILE" | compose exec -T "$PG_SERVICE" pg_restore --list >/dev/null; then
  ERROR_CODE="verify"
  exit 1
fi

SHA256="$(file_sha256 "$TMP_FILE")"
mv -- "$TMP_FILE" "$FINAL"
TMP_FILE=""
chmod 600 "$FINAL"

# Перечитываем уже записанный файл: если диск/ФС повредили данные при записи,
# успехом это не считаем.
if [ "$(file_sha256 "$FINAL")" != "$SHA256" ]; then
  rm -f -- "$FINAL"
  ERROR_CODE="write"
  exit 1
fi

FINISHED_AT="$(now_iso)"
FINISHED_EPOCH="$(now_epoch)"
DURATION=$(( FINISHED_EPOCH - START_EPOCH ))
[ "$DURATION" -lt 0 ] && DURATION=0
write_summary "$META" "ok" 0 "" "$STARTED_AT" "$FINISHED_AT" "$DURATION" "$SIZE" "$SHA256" "$(basename "$FINAL")"

# Retention: удаляем только файлы бэкапов и их метаданные, не ключ/статусы и
# не только что созданный файл (даже если mtime/часы неожиданные). Ошибка
# find/rm — ошибка запуска, а не молчаливое «старые остались навсегда».
RETENTION_LIST="$BACKUP_DIR/.retention.$$"
if ! find "$BACKUP_DIR" -maxdepth 1 -type f \
  \( -name "${PREFIX}-*.dump.enc" -o -name "${PREFIX}-*.dump.enc.json" \) \
  -mmin +"$(( RETENTION_DAYS * 1440 ))" -print0 > "$RETENTION_LIST"; then
  rm -f -- "$RETENTION_LIST"
  ERROR_CODE="retention"
  exit 1
fi
mapfile -d '' -t OLD_FILES < "$RETENTION_LIST"
rm -f -- "$RETENTION_LIST"
REMOVED=0
for old_file in "${OLD_FILES[@]}"; do
  if [ "$old_file" = "$FINAL" ] || [ "$old_file" = "$META" ]; then
    continue
  fi
  if ! rm -f -- "$old_file"; then
    ERROR_CODE="retention"
    exit 1
  fi
  REMOVED=$(( REMOVED + 1 ))
done

write_metrics 1 0 "$DURATION" "$SIZE" "$FINISHED_EPOCH" "$FINISHED_EPOCH"

printf '%s\n' "$FINISHED_EPOCH" > "$LAST_SUCCESS_FILE.tmp.$$"
mv -f "$LAST_SUCCESS_FILE.tmp.$$" "$LAST_SUCCESS_FILE"

write_summary "$STATE_FILE" "ok" 0 "" "$STARTED_AT" "$FINISHED_AT" \
  "$DURATION" "$SIZE" "$SHA256" "$(basename "$FINAL")"

DONE=1
trap - EXIT
echo "backup: ok file=$(basename "$FINAL") size=${SIZE}B duration=${DURATION}s sha256=$SHA256"
echo "backup: retention удалил ${REMOVED} файлов старше ${RETENTION_DAYS} дн."
exit 0
