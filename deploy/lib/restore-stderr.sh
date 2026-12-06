# Фильтр stderr для deploy/restore.sh. Подключается через source.
# Печатает только строки pg_restore/psql и обрезает хвост после ERROR:
# DETAIL/HINT/CONTEXT/COMMAND/LINE и значения строк в общий лог не попадают.
restore_safe_stderr() {
  local file="$1"
  [ -s "$file" ] || return 0
  grep -E '^(pg_restore|psql):|^(Cannot connect to the Docker daemon|Error response from daemon|service ".*" is not running|no such service|docker: )' "$file" 2>/dev/null \
    | sed -E 's/[[:space:]]*:?[[:space:]]*ERROR:.*$//' \
    | awk 'length($0) > 300 { $0 = substr($0, 1, 300) } { print }' \
    | head -n 5 || true
}
