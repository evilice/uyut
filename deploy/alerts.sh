#!/usr/bin/env bash
# Контур алертов R1 (US-23/T-05): cron на хосте VDS каждые 5 минут.
#
# Что делает:
#   - собирает сигналы: /api/metrics приложения (scrape через docker compose
#     exec app node + fetch, токен — через stdin, не в argv), backup.prom/
#     restore.prom на хосте (TD-035: каталог бэкапов 700 root, контейнеру не
#     доступен), диск — df по проекту и каталогу бэкапов;
#   - сравнивает с порогами и поднимает алерты кодов из каталога
#     (docs/alerts-runbook.md, packages/max/src/message.js);
#   - анти-шум: состояние per-code в ALERT_STATE_DIR, cooldown на повтор,
#     повтор только при сохраняющейся проблеме; при восстановлении —
#     сообщение «✅ Восстановлено»; коды с недоступным источником не
#     «восстанавливаются» молча;
#   - каналы: MAX — событие alert.raised в outbox (доставляет worker,
#     US-05/T-04); если БД/worker недоступны или enqueue не удался — прямой
#     MAX Bot API с хоста. Telegram разработчика — всегда напрямую,
#     не зависит от БД/worker/app. Отказ VDS — алерты не уходят,
#     принятый риск R1;
#   - текст: рендер packages/max через node в контейнере app (единый каталог
#     с worker); app недоступен — сокращённый текст с кодом и runbook;
#   - секреты не попадают в argv (curl --config -, токен метрик через stdin),
#     логи и метрики — только технические коды и счётчики, без ПДн;
#   - пишет alerts.prom (доставленные/подавленные/ошибки, firing, scrape);
#   - не запускается параллельно (flock, код 75).
#
# Запуск по cron (см. docs/alerts-runbook.md):
#   */5 * * * * root cd /srv/uyut && ./deploy/alerts.sh >>/var/log/uyut-alerts.log 2>&1
#
# Настройки (env; читаются также из .env точечно, как в backup.sh):
#   METRICS_TOKEN                  обязателен (≥ 16 символов без пробелов) — scrape /api/metrics
#   MAX_BOT_TOKEN / MAX_CHAT_ID    канал MAX (рабочая группа); без них — только Telegram
#   TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID  канал разработчика; без них — только MAX
#   ALERT_STATE_DIR                /var/lib/uyut-alerts — состояние, lock, alerts.prom
#   ALERT_COOLDOWN_SEC             21600 (6 ч) — повтор при сохраняющейся проблеме
#   ALERT_HEARTBEAT_MAX_AGE_SEC    300 — worker_stopped
#   ALERT_OUTBOX_MAX_LAG_SEC       900 — outbox_lag (как READY_OUTBOX_MAX_LAG_SEC)
#   ALERT_DISK_MIN_PERCENT         10 — disk_full (доступно меньше, warning)
#   ALERT_BACKUP_MAX_AGE_HOURS     25 — backup_old (RPO 24 ч + запас на cron)
#   ALERT_RESTORE_MAX_AGE_DAYS     8 — restore_old (недельный restore-test + запас)
#   ALERT_RETENTION_MAX_AGE_HOURS  36 — retention_old (ежедневный retention + запас)
#   ALERT_COMPOSE_FILE             docker-compose.yml
#   ALERT_COMPOSE_PROJECT          (пусто — имя проекта compose по каталогу)
#   ALERT_APP_SERVICE              app
#   ALERT_PG_SERVICE               db
#   ALERT_ENV_FILE                 .env
#   BACKUP_DIR                     ./backups — где лежат backup.prom/restore.prom
#   ALERT_SEND_TEST                <код> — разовая тестовая отправка в настроенные
#                                  каналы (помечена «ТЕСТ», всегда напрямую,
#                                  состояние и счётчики не трогает); читается
#                                  только из env, не из .env
#
# Коды выхода: 0 — прогон завершён; 1 — ошибка конфигурации/сбора;
# 75 — параллельный запуск пропущен.
set -Eeuo pipefail
umask 077

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"

ENV_FILE="${ALERT_ENV_FILE:-$PROJECT_ROOT/.env}"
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

COMPOSE_FILE="$(env_value ALERT_COMPOSE_FILE docker-compose.yml)"
COMPOSE_PROJECT="$(env_value ALERT_COMPOSE_PROJECT '')"
APP_SERVICE="$(env_value ALERT_APP_SERVICE app)"
PG_SERVICE="$(env_value ALERT_PG_SERVICE db)"
PG_DB="$(env_value POSTGRES_DB uyut)"
PG_USER="$(env_value POSTGRES_USER uyut)"
BACKUP_DIR="$(env_value BACKUP_DIR "$PROJECT_ROOT/backups")"
STATE_DIR="$(env_value ALERT_STATE_DIR /var/lib/uyut-alerts)"
METRICS_TOKEN="$(env_value METRICS_TOKEN '')"
MAX_BOT_TOKEN="$(env_value MAX_BOT_TOKEN '')"
MAX_CHAT_ID="$(env_value MAX_CHAT_ID '')"
TELEGRAM_BOT_TOKEN="$(env_value TELEGRAM_BOT_TOKEN '')"
TELEGRAM_CHAT_ID="$(env_value TELEGRAM_CHAT_ID '')"
# Разовая тестовая отправка — только из реального окружения, не из .env:
# забытый ключ в .env слал бы «ТЕСТ» каждые 5 минут (как BACKUP_ALLOW_SAME_DEVICE).
SEND_TEST="${ALERT_SEND_TEST:-}"

COOLDOWN_SEC_RAW="$(env_value ALERT_COOLDOWN_SEC 21600)"
HEARTBEAT_MAX_AGE_RAW="$(env_value ALERT_HEARTBEAT_MAX_AGE_SEC 300)"
OUTBOX_MAX_LAG_RAW="$(env_value ALERT_OUTBOX_MAX_LAG_SEC 900)"
DISK_MIN_PERCENT_RAW="$(env_value ALERT_DISK_MIN_PERCENT 10)"
BACKUP_MAX_AGE_HOURS_RAW="$(env_value ALERT_BACKUP_MAX_AGE_HOURS 25)"
RESTORE_MAX_AGE_DAYS_RAW="$(env_value ALERT_RESTORE_MAX_AGE_DAYS 8)"
RETENTION_MAX_AGE_HOURS_RAW="$(env_value ALERT_RETENTION_MAX_AGE_HOURS 36)"

# Коды алертов R1 и уровни. Каталог текстов — packages/max/src/message.js,
# разбор — docs/alerts-runbook.md. Порядок фиксирован для журнала.
CODES="app_unavailable db_unavailable worker_stopped outbox_lag outbox_dead max_auth disk_full backup_failed backup_old restore_failed restore_old retention_failed retention_old audit_write_errors"
declare -A SEVERITY=(
  [app_unavailable]=critical
  [db_unavailable]=critical
  [worker_stopped]=critical
  [outbox_lag]=warning
  [outbox_dead]=warning
  [max_auth]=critical
  [disk_full]=warning
  [backup_failed]=critical
  [backup_old]=critical
  [restore_failed]=critical
  [restore_old]=warning
  [retention_failed]=critical
  [retention_old]=warning
  [audit_write_errors]=warning
)

NOW_EPOCH="$(date +%s)"
RUN_OK=0
DONE=0
COUNTERS_LOADED=0
METRICS_OK=0
DB_OK=0
HEARTBEAT_FRESH=0
MAX_CONFIGURED=0
TG_CONFIGURED=0
DELIVERED_MAX_OUTBOX=0
DELIVERED_MAX_DIRECT=0
DELIVERED_TG=0
RESOLVED_MAX=0
RESOLVED_TG=0
FAILED_MAX=0
FAILED_TG=0
SUPPRESSED=0
PREV_DELIVERED_MAX_OUTBOX=0
PREV_DELIVERED_MAX_DIRECT=0
PREV_DELIVERED_TG=0
PREV_RESOLVED_MAX=0
PREV_RESOLVED_TG=0
PREV_FAILED_MAX=0
PREV_FAILED_TG=0
PREV_SUPPRESSED=0

compose() {
  local args=(-f "$COMPOSE_FILE")
  if [ -n "$COMPOSE_PROJECT" ]; then
    args+=(-p "$COMPOSE_PROJECT")
  fi
  docker compose "${args[@]}" "$@"
}

json_escape() {
  local value="${1-}"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  value="${value//$'\n'/\\n}"
  value="${value//$'\r'/\\r}"
  value="${value//$'\t'/\\t}"
  printf '%s' "$value"
}

# Экранирование для двойной кавычки curl --config: обратный слэш и кавычка.
curl_config_escape() {
  local value="${1-}"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  printf '%s' "$value"
}

html_escape() {
  local value="${1-}"
  value="${value//$'\r'/ }"
  value="${value//$'\n'/ }"
  value="${value//&/&amp;}"
  value="${value//</&lt;}"
  value="${value//>/&gt;}"
  printf '%s' "$value"
}

die_config() {
  echo "alerts: $1" >&2
  exit 1
}

require_int() { # имя значение min max → нормализованное значение
  local name="$1" value="$2" min="$3" max="$4"
  case "$value" in
    ''|*[!0-9]*) die_config "$name должен быть целым числом от $min до $max." ;;
  esac
  # Длина ограничена: астрономическое значение переполнило бы арифметику bash.
  if [ "${#value}" -gt 15 ]; then
    die_config "$name должен быть целым числом от $min до $max."
  fi
  value=$(( 10#$value ))
  if [ "$value" -lt "$min" ] || [ "$value" -gt "$max" ]; then
    die_config "$name должен быть целым числом от $min до $max."
  fi
  printf '%s' "$value"
}

# Значение метрики из Prometheus-текста (переменная METRICS_TEXT или файл).
# Пустая строка — метрики нет (отличается от нуля).
metric_value() { # имя
  awk -v name="$1" '$1 == name { print $2; found = 1; exit } END { if (!found) print "" }'
}
file_metric() { # файл имя
  awk -v name="$2" '$1 == name { print $2; found = 1; exit } END { if (!found) print "" }' "$1"
}
int_or_empty() {
  case "${1-}" in
    ''|*[!0-9]*) printf '' ;;
    *)
      # Защита от переполнения арифметики bash на испорченных метриках.
      if [ "${#1}" -gt 15 ]; then printf ''; else printf '%s' "$1"; fi
      ;;
  esac
}

write_metrics() { # success
  local success="$1" firing=0 tmp
  firing="$(find "$STATE_DIR" -maxdepth 1 -type f -name '*.state' 2>/dev/null | wc -l | tr -d ' ')"
  tmp="$STATE_DIR/alerts.prom.tmp.$$"
  {
    printf '# HELP uyut_alerts_delivered_total Успешные отправки алертов по каналам (max_outbox — принят в outbox).\n'
    printf '# TYPE uyut_alerts_delivered_total counter\n'
    printf 'uyut_alerts_delivered_total{channel="max_outbox"} %s\n' "$(( PREV_DELIVERED_MAX_OUTBOX + DELIVERED_MAX_OUTBOX ))"
    printf 'uyut_alerts_delivered_total{channel="max_direct"} %s\n' "$(( PREV_DELIVERED_MAX_DIRECT + DELIVERED_MAX_DIRECT ))"
    printf 'uyut_alerts_delivered_total{channel="telegram"} %s\n' "$(( PREV_DELIVERED_TG + DELIVERED_TG ))"
    printf '# HELP uyut_alerts_resolved_total Успешные отправки сообщений о восстановлении.\n'
    printf '# TYPE uyut_alerts_resolved_total counter\n'
    printf 'uyut_alerts_resolved_total{channel="max"} %s\n' "$(( PREV_RESOLVED_MAX + RESOLVED_MAX ))"
    printf 'uyut_alerts_resolved_total{channel="telegram"} %s\n' "$(( PREV_RESOLVED_TG + RESOLVED_TG ))"
    printf '# HELP uyut_alerts_failed_total Неудачные отправки по каналам; повтор на следующем прогоне.\n'
    printf '# TYPE uyut_alerts_failed_total counter\n'
    printf 'uyut_alerts_failed_total{channel="max"} %s\n' "$(( PREV_FAILED_MAX + FAILED_MAX ))"
    printf 'uyut_alerts_failed_total{channel="telegram"} %s\n' "$(( PREV_FAILED_TG + FAILED_TG ))"
    printf '# HELP uyut_alerts_suppressed_total Повторы, подавленные cooldown.\n'
    printf '# TYPE uyut_alerts_suppressed_total counter\n'
    printf 'uyut_alerts_suppressed_total %s\n' "$(( PREV_SUPPRESSED + SUPPRESSED ))"
    printf '# HELP uyut_alerts_firing Алерты в состоянии firing после прогона (включая не оценённые в этом прогоне).\n'
    printf '# TYPE uyut_alerts_firing gauge\n'
    printf 'uyut_alerts_firing %s\n' "$firing"
    printf '# HELP uyut_alerts_scrape_ok 1 — /api/metrics приложения отвечал в этом прогоне.\n'
    printf '# TYPE uyut_alerts_scrape_ok gauge\n'
    printf 'uyut_alerts_scrape_ok %s\n' "$METRICS_OK"
    printf '# HELP uyut_alerts_last_run_timestamp_seconds Время последнего прогона.\n'
    printf '# TYPE uyut_alerts_last_run_timestamp_seconds gauge\n'
    printf 'uyut_alerts_last_run_timestamp_seconds %s\n' "$NOW_EPOCH"
    printf '# HELP uyut_alerts_last_run_success 1 — прогон завершён без внутренней ошибки.\n'
    printf '# TYPE uyut_alerts_last_run_success gauge\n'
    printf 'uyut_alerts_last_run_success %s\n' "$success"
  } > "$tmp"
  mv -f "$tmp" "$STATE_DIR/alerts.prom"
  chmod 600 "$STATE_DIR/alerts.prom"
}

on_error() {
  local code=$?
  [ "$DONE" = "1" ] && return 0
  echo "alerts: FAILED code=$code" >&2
  if [ "$COUNTERS_LOADED" = "1" ]; then
    write_metrics 0 || true
  fi
}

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"
trap on_error EXIT

COOLDOWN_SEC="$(require_int ALERT_COOLDOWN_SEC "$COOLDOWN_SEC_RAW" 0 604800)"
HEARTBEAT_MAX_AGE="$(require_int ALERT_HEARTBEAT_MAX_AGE_SEC "$HEARTBEAT_MAX_AGE_RAW" 1 86400)"
OUTBOX_MAX_LAG="$(require_int ALERT_OUTBOX_MAX_LAG_SEC "$OUTBOX_MAX_LAG_RAW" 1 86400)"
DISK_MIN_PERCENT="$(require_int ALERT_DISK_MIN_PERCENT "$DISK_MIN_PERCENT_RAW" 1 99)"
BACKUP_MAX_AGE_HOURS="$(require_int ALERT_BACKUP_MAX_AGE_HOURS "$BACKUP_MAX_AGE_HOURS_RAW" 1 8760)"
RESTORE_MAX_AGE_DAYS="$(require_int ALERT_RESTORE_MAX_AGE_DAYS "$RESTORE_MAX_AGE_DAYS_RAW" 1 365)"
RETENTION_MAX_AGE_HOURS="$(require_int ALERT_RETENTION_MAX_AGE_HOURS "$RETENTION_MAX_AGE_HOURS_RAW" 1 8760)"

for tool in docker curl flock awk sed grep df stat date head tail wc find; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    die_config "не найдена команда $tool."
  fi
done

# Метрики закрыты токеном (US-23/T-04): без него scrape дал бы 404 и ложный
# app_unavailable. Требуем токен той же формы, что apps/api/config.js.
if [ "${#METRICS_TOKEN}" -lt 16 ]; then
  die_config "METRICS_TOKEN не задан или короче 16 символов; задайте его в .env (openssl rand -hex 24) и перезапустите app."
fi
case "$METRICS_TOKEN" in
  *[[:space:]]*) die_config "METRICS_TOKEN не должен содержать пробелов." ;;
esac

if [ -n "$MAX_BOT_TOKEN" ] && [ -n "$MAX_CHAT_ID" ]; then
  MAX_CONFIGURED=1
fi
if [ -n "$TELEGRAM_BOT_TOKEN" ] && [ -n "$TELEGRAM_CHAT_ID" ]; then
  TG_CONFIGURED=1
fi
if [ "$MAX_CONFIGURED" != "1" ] && [ "$TG_CONFIGURED" != "1" ]; then
  die_config "не настроен ни один канал: задайте MAX_BOT_TOKEN/MAX_CHAT_ID и/или TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID."
fi
if [ "$MAX_CONFIGURED" = "1" ]; then
  MAX_CHAT_DIGITS="${MAX_CHAT_ID#-}"
  case "$MAX_CHAT_DIGITS" in
    ''|*[!0-9]*) die_config "MAX_CHAT_ID должен быть числом." ;;
  esac
  # Кавычки/слэши сломали бы curl --config; переводы строк запрещены.
  case "$MAX_BOT_TOKEN" in
    *'"'*|*'\'*|*$'\n'*|*$'\r'*) die_config "MAX_BOT_TOKEN содержит недопустимые символы." ;;
  esac
fi
if [ "$TG_CONFIGURED" = "1" ]; then
  TG_CHAT_DIGITS="${TELEGRAM_CHAT_ID#-}"
  case "$TG_CHAT_DIGITS" in
    ''|*[!0-9]*) die_config "TELEGRAM_CHAT_ID должен быть числом (для групп — отрицательным)." ;;
  esac
  case "$TELEGRAM_BOT_TOKEN" in
    *'"'*|*'\'*|*$'\n'*|*$'\r'*) die_config "TELEGRAM_BOT_TOKEN содержит недопустимые символы." ;;
  esac
fi
if [ "$MAX_CONFIGURED" != "1" ]; then
  echo "alerts: ВНИМАНИЕ: канал MAX не настроен (MAX_BOT_TOKEN/MAX_CHAT_ID); алерты идут только в Telegram." >&2
fi
if [ "$TG_CONFIGURED" != "1" ]; then
  echo "alerts: ВНИМАНИЕ: Telegram не настроен (TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID); алерты идут только в MAX." >&2
fi

# Блокировка от параллельного запуска: второй cron-запуск быстро завершается.
exec 9>"$STATE_DIR/.alerts.lock"
if ! flock -n 9; then
  trap - EXIT
  echo "alerts: уже выполняется (lock $STATE_DIR/.alerts.lock), пропуск." >&2
  exit 75
fi

# Кумулятивные счётчики переживают прогоны: читаем свой же alerts.prom.
prev_value() { # имя_family суффикс_строки
  if [ -f "$STATE_DIR/alerts.prom" ]; then
    awk -v prefix="$1" 'index($1, prefix) == 1 { s += $2 } END { print s + 0 }' "$STATE_DIR/alerts.prom"
  else
    printf '0'
  fi
}
PREV_DELIVERED_MAX_OUTBOX="$(prev_value 'uyut_alerts_delivered_total{channel="max_outbox"}')"
PREV_DELIVERED_MAX_DIRECT="$(prev_value 'uyut_alerts_delivered_total{channel="max_direct"}')"
PREV_DELIVERED_TG="$(prev_value 'uyut_alerts_delivered_total{channel="telegram"}')"
PREV_RESOLVED_MAX="$(prev_value 'uyut_alerts_resolved_total{channel="max"}')"
PREV_RESOLVED_TG="$(prev_value 'uyut_alerts_resolved_total{channel="telegram"}')"
PREV_FAILED_MAX="$(prev_value 'uyut_alerts_failed_total{channel="max"}')"
PREV_FAILED_TG="$(prev_value 'uyut_alerts_failed_total{channel="telegram"}')"
PREV_SUPPRESSED="$(prev_value 'uyut_alerts_suppressed_total')"
COUNTERS_LOADED=1

# --- Сбор сигналов -----------------------------------------------------------

# Токен метрик передаётся через stdin и живёт только в памяти node-процесса:
# в argv хоста и контейнера его нет (wget --header="Bearer $TOKEN" раскрыл бы
# токен в argv wget, видимый через /proc с хоста).
scrape_metrics() {
  printf '%s\n' "$METRICS_TOKEN" | compose exec -T "$APP_SERVICE" node -e '
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", async () => {
      const token = input.split("\n")[0].trim();
      try {
        const response = await fetch("http://127.0.0.1:3000/api/metrics?format=prometheus", {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) process.exit(1);
        process.stdout.write(await response.text());
      } catch {
        process.exit(1);
      }
    });
  '
}

METRICS_TEXT=""
if METRICS_TEXT="$(scrape_metrics 2>/dev/null)"; then
  if [ -n "$METRICS_TEXT" ]; then
    METRICS_OK=1
  fi
fi
if [ "$METRICS_OK" != "1" ]; then
  echo "alerts: scrape /api/metrics не удался (app недоступен или токен неверен)." >&2
fi

# --- Оценка порогов ----------------------------------------------------------

declare -A FIRING=()
declare -A EVALUATED=()
mark() { EVALUATED[$1]=1; }
fire() { EVALUATED[$1]=1; FIRING[$1]=1; }

if [ "$METRICS_OK" = "1" ]; then
  mark app_unavailable
else
  fire app_unavailable
fi

if [ "$METRICS_OK" = "1" ]; then
  DB_OK_VALUE="$(printf '%s\n' "$METRICS_TEXT" | metric_value uyut_metrics_db_ok)"
  if [ "$DB_OK_VALUE" = "1" ]; then
    DB_OK=1
    mark db_unavailable

    HB_AGE="$(int_or_empty "$(printf '%s\n' "$METRICS_TEXT" | metric_value uyut_worker_heartbeat_age_seconds)")"
    if [ -n "$HB_AGE" ] && [ "$HB_AGE" -le "$HEARTBEAT_MAX_AGE" ]; then
      HEARTBEAT_FRESH=1
      mark worker_stopped
    else
      fire worker_stopped
    fi

    LAG="$(int_or_empty "$(printf '%s\n' "$METRICS_TEXT" | metric_value uyut_outbox_oldest_pending_age_seconds)")"
    if [ -z "$LAG" ]; then LAG=0; fi
    if [ "$LAG" -gt "$OUTBOX_MAX_LAG" ]; then fire outbox_lag; else mark outbox_lag; fi

    DEAD="$(int_or_empty "$(printf '%s\n' "$METRICS_TEXT" | metric_value uyut_outbox_dead)")"
    if [ -z "$DEAD" ]; then DEAD=0; fi
    if [ "$DEAD" -gt 0 ]; then fire outbox_dead; else mark outbox_dead; fi

    # MAX 401/403: клиент MAX даёт max_config (401) и access (403/404);
    # http_* — совместимость с прямой классификацией по статусу.
    # [{]/[}] вместо \{/\} — переносимо между gawk/mawk/busybox awk.
    MAX_ERRORS="$(printf '%s\n' "$METRICS_TEXT" | awk '
      $1 ~ /^uyut_outbox_error_events[{]code="(max_config|max_access|max_auth|access|http_401|http_403)"[}]$/ { s += $2 }
      END { print s + 0 }')"
    if [ "$MAX_ERRORS" -gt 0 ]; then fire max_auth; else mark max_auth; fi

    AUDIT_ERRORS="$(printf '%s\n' "$METRICS_TEXT" | awk '
      $1 ~ /^uyut_audit_write_errors_total[{]/ { s += $2 }
      END { print s + 0 }')"
    if [ "$AUDIT_ERRORS" -gt 0 ]; then fire audit_write_errors; else mark audit_write_errors; fi

    # Retention: состояние пишется только apply-запуском. Нет метрики —
    # джоба ещё не запускалась (или старая схема): не оцениваем, чтобы не
    # поднять ложный алерт и не снять существующее firing.
    RETENTION_SUCCESS="$(int_or_empty "$(printf '%s\n' "$METRICS_TEXT" | metric_value uyut_retention_last_run_success)")"
    if [ -n "$RETENTION_SUCCESS" ]; then
      if [ "$RETENTION_SUCCESS" = "1" ]; then mark retention_failed; else fire retention_failed; fi
      RETENTION_AGE="$(int_or_empty "$(printf '%s\n' "$METRICS_TEXT" | metric_value uyut_retention_last_run_age_seconds)")"
      if [ -n "$RETENTION_AGE" ] && [ "$RETENTION_AGE" -le "$(( RETENTION_MAX_AGE_HOURS * 3600 ))" ]; then
        mark retention_old
      else
        fire retention_old
      fi
    fi
  else
    fire db_unavailable
    # Сигналы worker/outbox/MAX/аудита недоступны — состояние не трогаем.
  fi
fi

# Диск: минимум по проекту и каталогу бэкапов (на VDS один диск, TD-034).
DISK_PERCENT=""
for disk_path in "$PROJECT_ROOT" "$BACKUP_DIR"; do
  if [ ! -d "$disk_path" ]; then continue; fi
  DISK_LINE="$(df -B1 --output=avail,size "$disk_path" 2>/dev/null | tail -n 1 || true)"
  DISK_AVAIL="$(printf '%s' "$DISK_LINE" | awk '{print $1}')"
  DISK_SIZE="$(printf '%s' "$DISK_LINE" | awk '{print $2}')"
  DISK_AVAIL="$(int_or_empty "$DISK_AVAIL")"
  DISK_SIZE="$(int_or_empty "$DISK_SIZE")"
  if [ -z "$DISK_AVAIL" ] || [ -z "$DISK_SIZE" ] || [ "$DISK_SIZE" -le 0 ]; then
    continue
  fi
  PERCENT=$(( DISK_AVAIL * 100 / DISK_SIZE ))
  if [ -z "$DISK_PERCENT" ] || [ "$PERCENT" -lt "$DISK_PERCENT" ]; then
    DISK_PERCENT="$PERCENT"
  fi
done
if [ -n "$DISK_PERCENT" ]; then
  if [ "$DISK_PERCENT" -lt "$DISK_MIN_PERCENT" ]; then fire disk_full; else mark disk_full; fi
else
  echo "alerts: ВНИМАНИЕ: df не дал чисел; диск не оценён." >&2
fi

# Бэкап и восстановление: файлы на хосте (TD-035), не endpoint приложения.
# Нет файла — статус последнего запуска неизвестен: backup_failed/restore_failed
# НЕ оцениваются (существующее firing-состояние сохраняется, ложного
# «восстановлено» не будет).
BACKUP_PROM="$BACKUP_DIR/backup.prom"
if [ ! -f "$BACKUP_PROM" ]; then
  fire backup_old
else
  BACKUP_SUCCESS="$(file_metric "$BACKUP_PROM" uyut_backup_last_run_success)"
  if [ "$BACKUP_SUCCESS" = "1" ]; then mark backup_failed; else fire backup_failed; fi
  BACKUP_LAST_SUCCESS="$(int_or_empty "$(file_metric "$BACKUP_PROM" uyut_backup_last_success_timestamp_seconds)")"
  BACKUP_AGE=999999999
  if [ -n "$BACKUP_LAST_SUCCESS" ] && [ "$BACKUP_LAST_SUCCESS" -gt 0 ]; then
    BACKUP_AGE=$(( NOW_EPOCH - BACKUP_LAST_SUCCESS ))
    if [ "$BACKUP_AGE" -lt 0 ]; then BACKUP_AGE=0; fi
  fi
  if [ "$BACKUP_AGE" -gt "$(( BACKUP_MAX_AGE_HOURS * 3600 ))" ]; then
    fire backup_old
  else
    mark backup_old
  fi
fi

RESTORE_PROM="$BACKUP_DIR/restore.prom"
if [ ! -f "$RESTORE_PROM" ]; then
  fire restore_old
else
  RESTORE_SUCCESS="$(file_metric "$RESTORE_PROM" uyut_restore_last_run_success)"
  if [ "$RESTORE_SUCCESS" = "1" ]; then mark restore_failed; else fire restore_failed; fi
  if [ "$RESTORE_SUCCESS" = "1" ]; then
    RESTORE_TS="$(int_or_empty "$(file_metric "$RESTORE_PROM" uyut_restore_last_run_timestamp_seconds)")"
    RESTORE_AGE=999999999
    if [ -n "$RESTORE_TS" ] && [ "$RESTORE_TS" -gt 0 ]; then
      RESTORE_AGE=$(( NOW_EPOCH - RESTORE_TS ))
      if [ "$RESTORE_AGE" -lt 0 ]; then RESTORE_AGE=0; fi
    fi
    if [ "$RESTORE_AGE" -gt "$(( RESTORE_MAX_AGE_DAYS * 86400 ))" ]; then
      fire restore_old
    else
      mark restore_old
    fi
  fi
  # Последний restore-test упал — это restore_failed; возраст успешного
  # восстановления неизвестен, restore_old не оценивается (firing сохраняется).
fi

# --- Текст и каналы ----------------------------------------------------------

# MAX API (platform-api2.max.ru) использует CA Минцифры — как и app/worker
# через NODE_EXTRA_CA_CERTS. Хостовый curl системному хранилищу его не
# доверяет: без бандла прямые отправки падают на TLS (status=000). Бандл
# собирается каждый прогон: системные CA + certs/russian_trusted.pem.
CURL_CA_ARGS=()
CA_BUNDLE="$STATE_DIR/.ca-bundle.pem"
SYSTEM_CA=/etc/ssl/certs/ca-certificates.crt
RUSSIAN_CA="$PROJECT_ROOT/certs/russian_trusted.pem"
if [ -f "$SYSTEM_CA" ] || [ -f "$RUSSIAN_CA" ]; then
  if [ -f "$SYSTEM_CA" ]; then
    cat "$SYSTEM_CA" > "$CA_BUNDLE"
  else
    : > "$CA_BUNDLE"
  fi
  if [ -f "$RUSSIAN_CA" ]; then
    cat "$RUSSIAN_CA" >> "$CA_BUNDLE"
  fi
  chmod 600 "$CA_BUNDLE"
  CURL_CA_ARGS=(--cacert "$CA_BUNDLE")
fi
if [ "$MAX_CONFIGURED" = "1" ] && [ ! -f "$RUSSIAN_CA" ]; then
  echo "alerts: ВНИМАНИЕ: нет $RUSSIAN_CA (CA Минцифры); прямые отправки MAX могут падать на TLS." >&2
fi

# Единый каталог текстов с worker: рендер packages/max в контейнере app.
# Контейнер недоступен — сокращённый текст с кодом и ссылкой на runbook.
render_text() { # kind(alert|resolved) code severity
  local kind="$1" code="$2" severity="$3" text=""
  text="$(compose exec -T "$APP_SERVICE" node -e 'import("./packages/max/src/message.js").then((m) => { const code = process.argv[1]; const r = process.argv[2] === "resolved" ? m.renderAlertResolved({ code }) : m.renderAlertRaised({ code, severity: process.argv[3] }); process.stdout.write(r.text); }).catch(() => process.exit(1));' "$code" "$kind" "$severity" 2>/dev/null)" || text=""
  if [ -z "$text" ]; then
    if [ "$kind" = "resolved" ]; then
      text="$(printf '<b>✅ Восстановлено: %s</b>\nПроблема больше не наблюдается.\nRunbook: docs/alerts-runbook.md (VDS: /srv/uyut/docs/alerts-runbook.md)' "$(html_escape "$code")")"
    else
      text="$(printf '<b>⚠️ Алерт: %s</b>\nУровень: %s\nТекст сокращён: приложение недоступно.\nRunbook: docs/alerts-runbook.md (VDS: /srv/uyut/docs/alerts-runbook.md)' \
        "$(html_escape "$code")" "$(html_escape "$severity")")"
    fi
  fi
  printf '%s' "$text"
}

# Секреты — только в stdin-конфиге curl, не в argv; тело ответа во временный
# файл 600 удаляется. В лог — лишь HTTP-код и результат.
send_telegram() { # text
  local text="$1" body status tmp
  body="$(printf '{"chat_id":"%s","text":"%s","parse_mode":"HTML","disable_web_page_preview":true}' \
    "$(json_escape "$TELEGRAM_CHAT_ID")" "$(json_escape "$text")")"
  tmp="$STATE_DIR/.telegram-response.$$"
  status="$(printf '%s\n' \
    'request = "POST"' \
    'header = "Content-Type: application/json"' \
    "url = \"https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage\"" \
    "data = \"$(curl_config_escape "$body")\"" \
    | curl -sS --max-time 15 "${CURL_CA_ARGS[@]}" -o "$tmp" -w '%{http_code}' --config - 2>/dev/null)" || status="000"
  local ok=1
  if [ "$status" != "200" ] || ! grep -q '"ok"[[:space:]]*:[[:space:]]*true' "$tmp" 2>/dev/null; then
    ok=0
  fi
  rm -f -- "$tmp"
  if [ "$ok" != "1" ]; then
    echo "alerts: telegram send status=$status result=failed" >&2
    return 1
  fi
  return 0
}

send_max_direct() { # text
  local text="$1" body status tmp
  body="$(printf '{"text":"%s","format":"html"}' "$(json_escape "$text")")"
  tmp="$STATE_DIR/.max-response.$$"
  status="$(printf '%s\n' \
    'request = "POST"' \
    'header = "Content-Type: application/json"' \
    "header = \"Authorization: ${MAX_BOT_TOKEN}\"" \
    "url = \"https://platform-api2.max.ru/messages?chat_id=${MAX_CHAT_ID}&disable_link_preview=true\"" \
    "data = \"$(curl_config_escape "$body")\"" \
    | curl -sS --max-time 15 "${CURL_CA_ARGS[@]}" -o "$tmp" -w '%{http_code}' --config - 2>/dev/null)" || status="000"
  local ok=1
  # MAX: 200 с success:false — логический отказ (как в packages/max/src/client.js).
  if [ "$status" != "200" ] \
    || [ "$(head -c 1 "$tmp" 2>/dev/null)" != "{" ] \
    || grep -q '"success"[[:space:]]*:[[:space:]]*false' "$tmp" 2>/dev/null; then
    ok=0
  fi
  rm -f -- "$tmp"
  if [ "$ok" != "1" ]; then
    echo "alerts: max direct send status=$status result=failed" >&2
    return 1
  fi
  return 0
}

# Контракт карточки T-05: alert.raised в outbox, доставляет worker (US-05/T-04).
# Код и уровень — внутренние константы каталога, не пользовательский ввод.
# dedupe_key уникален на эпизод отправки: повтор после cooldown — новое событие.
enqueue_max() { # code severity epoch
  local sql
  sql="$(printf "INSERT INTO outbox_events (type, version, payload, dedupe_key, occurred_at) VALUES ('alert.raised', 1, '{\"code\":\"%s\",\"severity\":\"%s\"}'::jsonb, 'alert.raised:%s:%s', now()) ON CONFLICT (dedupe_key) DO NOTHING;" \
    "$1" "$2" "$1" "$3")"
  printf '%s\n' "$sql" | compose exec -T "$PG_SERVICE" sh -c \
    'PGPASSWORD="${POSTGRES_PASSWORD:-}" exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -t -A' >/dev/null
}

# Тестовая отправка (ручной smoke): всегда напрямую — MAX_CHAT_ID из env
# скрипта может быть тестовым чатом, а worker читает .env прода.
if [ -n "$SEND_TEST" ]; then
  # Тест не трогает состояние и счётчики: снимаем trap до валидации.
  trap - EXIT
  case " $CODES " in
    *" $SEND_TEST "*) ;;
    *) die_config "ALERT_SEND_TEST: неизвестный код $SEND_TEST." ;;
  esac
  TEST_TEXT="$(printf '🧪 ТЕСТ контура алертов (не инцидент):\n%s' "$(render_text alert "$SEND_TEST" "${SEVERITY[$SEND_TEST]}")")"
  TEST_OK=0
  if [ "$MAX_CONFIGURED" = "1" ]; then
    if send_max_direct "$TEST_TEXT"; then
      TEST_OK=1
      echo "alerts: test code=$SEND_TEST channel=max_direct result=ok"
    else
      echo "alerts: test code=$SEND_TEST channel=max_direct result=failed" >&2
    fi
  fi
  if [ "$TG_CONFIGURED" = "1" ]; then
    if send_telegram "$TEST_TEXT"; then
      TEST_OK=1
      echo "alerts: test code=$SEND_TEST channel=telegram result=ok"
    else
      echo "alerts: test code=$SEND_TEST channel=telegram result=failed" >&2
    fi
  fi
  DONE=1
  trap - EXIT
  if [ "$TEST_OK" != "1" ]; then
    exit 1
  fi
  exit 0
fi

# --- Анти-шум: состояние, cooldown, восстановление ---------------------------

# MAX через outbox возможен только при живой БД и свежем heartbeat worker'а;
# иначе событие некому доставлять — прямой MAX API с хоста.
MAX_MODE="direct"
if [ "$METRICS_OK" = "1" ] && [ "$DB_OK" = "1" ] && [ "$HEARTBEAT_FRESH" = "1" ]; then
  MAX_MODE="enqueue"
fi

handle_fire() { # code
  local code="$1" severity="${SEVERITY[$1]}" state="$STATE_DIR/$1.state" last=0 age_diff
  if [ -f "$state" ]; then
    last="$(int_or_empty "$(head -n 1 "$state" 2>/dev/null || true)")"
    if [ -z "$last" ]; then last=0; fi
    age_diff=$(( NOW_EPOCH - last ))
    # Отрицательная разница (часы ушли назад) — тоже cooldown, не спам.
    if [ "$age_diff" -lt "$COOLDOWN_SEC" ]; then
      SUPPRESSED=$(( SUPPRESSED + 1 ))
      echo "alerts: suppress code=$code cooldown_left=$(( COOLDOWN_SEC - age_diff ))s"
      return 0
    fi
  fi
  local text ok=0
  text="$(render_text alert "$code" "$severity")"
  if [ "$MAX_CONFIGURED" = "1" ]; then
    if [ "$MAX_MODE" = "enqueue" ] && enqueue_max "$code" "$severity" "$NOW_EPOCH"; then
      ok=1
      DELIVERED_MAX_OUTBOX=$(( DELIVERED_MAX_OUTBOX + 1 ))
      echo "alerts: fire code=$code severity=$severity channel=max_outbox result=ok"
    elif send_max_direct "$text"; then
      ok=1
      DELIVERED_MAX_DIRECT=$(( DELIVERED_MAX_DIRECT + 1 ))
      echo "alerts: fire code=$code severity=$severity channel=max_direct result=ok"
    else
      FAILED_MAX=$(( FAILED_MAX + 1 ))
      echo "alerts: fire code=$code severity=$severity channel=max result=failed" >&2
    fi
  fi
  if [ "$TG_CONFIGURED" = "1" ]; then
    if send_telegram "$text"; then
      ok=1
      DELIVERED_TG=$(( DELIVERED_TG + 1 ))
      echo "alerts: fire code=$code severity=$severity channel=telegram result=ok"
    else
      FAILED_TG=$(( FAILED_TG + 1 ))
      echo "alerts: fire code=$code severity=$severity channel=telegram result=failed" >&2
    fi
  fi
  if [ "$ok" = "1" ]; then
    printf '%s\n' "$NOW_EPOCH" > "$state.tmp.$$"
    mv -f "$state.tmp.$$" "$state"
  elif [ ! -f "$state" ]; then
    # Все каналы легли: помечаем firing без времени успеха — повтор на
    # следующем прогоне, а не через cooldown.
    printf '0\n' > "$state.tmp.$$"
    mv -f "$state.tmp.$$" "$state"
  fi
}

handle_recover() { # code
  local code="$1" state="$STATE_DIR/$1.state" last
  [ -f "$state" ] || return 0
  last="$(int_or_empty "$(head -n 1 "$state" 2>/dev/null || true)")"
  if [ -z "$last" ] || [ "$last" = "0" ]; then
    # Алерт не доставлялся — сообщение о восстановлении не нужно.
    rm -f -- "$state"
    echo "alerts: clear code=$code (алерт не доставлялся)"
    return 0
  fi
  local text ok=0
  text="$(render_text resolved "$code" "")"
  if [ "$MAX_CONFIGURED" = "1" ]; then
    if send_max_direct "$text"; then
      ok=1
      RESOLVED_MAX=$(( RESOLVED_MAX + 1 ))
      echo "alerts: recover code=$code channel=max_direct result=ok"
    else
      FAILED_MAX=$(( FAILED_MAX + 1 ))
      echo "alerts: recover code=$code channel=max_direct result=failed" >&2
    fi
  fi
  if [ "$TG_CONFIGURED" = "1" ]; then
    if send_telegram "$text"; then
      ok=1
      RESOLVED_TG=$(( RESOLVED_TG + 1 ))
      echo "alerts: recover code=$code channel=telegram result=ok"
    else
      FAILED_TG=$(( FAILED_TG + 1 ))
      echo "alerts: recover code=$code channel=telegram result=failed" >&2
    fi
  fi
  if [ "$ok" = "1" ]; then
    rm -f -- "$state"
  else
    # Не удалось уведомить о восстановлении — состояние остаётся, повтор.
    echo "alerts: recover code=$code отложено (каналы недоступны)" >&2
  fi
}

for code in $CODES; do
  if [ -z "${EVALUATED[$code]:-}" ]; then
    # Источник сигнала недоступен — состояние firing сохраняем как есть.
    continue
  fi
  if [ -n "${FIRING[$code]:-}" ]; then
    handle_fire "$code"
  else
    handle_recover "$code"
  fi
done

write_metrics 1
DONE=1
trap - EXIT
FIRING_COUNT="$(find "$STATE_DIR" -maxdepth 1 -type f -name '*.state' 2>/dev/null | wc -l | tr -d ' ')"
echo "alerts: run ok firing=$FIRING_COUNT delivered_max_outbox=$DELIVERED_MAX_OUTBOX delivered_max_direct=$DELIVERED_MAX_DIRECT delivered_tg=$DELIVERED_TG suppressed=$SUPPRESSED failed_max=$FAILED_MAX failed_tg=$FAILED_TG scrape=$METRICS_OK"
exit 0
