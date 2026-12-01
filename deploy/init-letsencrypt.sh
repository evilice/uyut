#!/usr/bin/env bash
# Первичная выдача TLS-сертификата Let's Encrypt для uyutengels.ru.
#
# Почему скрипт: nginx не стартует без ssl_certificate, а ACME-челлендж
# отдаёт именно nginx. Поэтому сначала кладём временный self-signed
# сертификат, поднимаем nginx, получаем настоящий и перезагружаем nginx.
#
# Идемпотентно: если сертификат уже есть, повторная выдача не запрашивается.
# Проверка на staging: ACME_STAGING=1 ./deploy/init-letsencrypt.sh
#
# Перед запуском:
#   - A-записи uyutengels.ru и www.uyutengels.ru указывают на этот сервер;
#   - AAAA-записей нет (сервер IPv4-only) — иначе Let's Encrypt пойдёт по IPv6;
#   - порты 80/443 открыты снаружи;
#   - .env содержит SITE_ORIGIN=https://uyutengels.ru и NODE_ENV=production.
set -euo pipefail

cd "$(dirname "$0")/.."

CERT_NAME=uyutengels.ru
DOMAINS=(uyutengels.ru www.uyutengels.ru)
LE_DIR=./deploy/letsencrypt
WEBROOT_DIR=./deploy/certbot-www

# Читаем только ACME-ключи: .env содержит секреты, source не нужен.
env_value() {
  local key="$1"
  if [ -n "${!key:-}" ]; then
    printf '%s' "${!key}"
  elif [ -f .env ]; then
    sed -n "s/^${key}=//p" .env | tail -n 1
  fi
}

ACME_EMAIL="$(env_value ACME_EMAIL)"
ACME_STAGING="$(env_value ACME_STAGING)"

compose() { docker compose "$@"; }

# Preflight: предупреждаем о типовых причинах отказа ACME, но не блокируем —
# IPv6 может быть настроен и корректно.
if command -v dig >/dev/null 2>&1; then
  a="$(dig +short "$CERT_NAME" A | tr '\n' ' ' || true)"
  aaaa="$(dig +short "$CERT_NAME" AAAA | tr '\n' ' ' || true)"
  echo "==> DNS $CERT_NAME: A=[${a% }] AAAA=[${aaaa% }]"
  if [ -n "$aaaa" ]; then
    echo "    ВНИМАНИЕ: есть AAAA. Если VPS IPv4-only, Let's Encrypt пойдёт по IPv6" >&2
    echo "    на старый хост и не пройдёт проверку. Удалите AAAA у регистратора." >&2
  fi
fi
case "$(env_value SITE_ORIGIN)" in
  https://*) ;;
  *) echo "    ВНИМАНИЕ: SITE_ORIGIN в .env должен быть https://uyutengels.ru" >&2 ;;
esac

mkdir -p "$LE_DIR" "$WEBROOT_DIR"

# Настоящий сертификат — только если certbot им управляет (есть renewal conf).
# Иначе live/ может быть временным self-signed или остатком прерванной выдачи;
# certbot на таком каталоге падает с «live directory exists».
HAVE_CERT=0
if [ -s "$LE_DIR/renewal/$CERT_NAME.conf" ] \
  && [ -s "$LE_DIR/live/$CERT_NAME/fullchain.pem" ] \
  && [ -s "$LE_DIR/live/$CERT_NAME/privkey.pem" ]; then
  HAVE_CERT=1
fi

if [ "$HAVE_CERT" = "0" ]; then
  echo "==> Удаление неуправляемых остатков сертификата"
  compose run --rm --entrypoint sh certbot -c "
    rm -rf /etc/letsencrypt/live/$CERT_NAME \
           /etc/letsencrypt/archive/$CERT_NAME \
           /etc/letsencrypt/renewal/$CERT_NAME.conf
  "

  echo "==> Временный self-signed сертификат, чтобы nginx запустился"
  compose run --rm --entrypoint sh certbot -c "
    set -e
    mkdir -p /etc/letsencrypt/live/$CERT_NAME
    openssl req -x509 -nodes -newkey rsa:2048 -days 1 \
      -keyout /etc/letsencrypt/live/$CERT_NAME/privkey.pem \
      -out /etc/letsencrypt/live/$CERT_NAME/fullchain.pem \
      -subj '/CN=$CERT_NAME'
  "
  DUMMY_CERT=1
else
  DUMMY_CERT=0
fi

echo "==> Запуск nginx"
# Без --build: изменения только в nginx/compose, образ app уже собран.
# Если образа app нет, compose соберёт его сам; --build здесь лишь заставляет
# BuildKit ходить в Docker Hub за метаданными base-образа.
compose up -d --force-recreate nginx

echo "==> Ожидание HTTP :80"
ready=0
for _ in $(seq 1 30); do
  if curl -fsS -o /dev/null --max-time 2 http://127.0.0.1/; then
    ready=1
    break
  fi
  sleep 1
done
if [ "$ready" != "1" ]; then
  echo "ОШИБКА: nginx не отвечает на :80. Логи:" >&2
  compose logs --tail=50 nginx >&2 || true
  exit 1
fi

if [ "$DUMMY_CERT" = "1" ]; then
  echo "==> Удаление временного сертификата"
  compose run --rm --entrypoint sh certbot -c "
    rm -rf /etc/letsencrypt/live/$CERT_NAME \
           /etc/letsencrypt/archive/$CERT_NAME \
           /etc/letsencrypt/renewal/$CERT_NAME.conf
  "
fi

echo "==> Запрос сертификата Let's Encrypt"
args=(certonly --webroot -w /var/www/certbot --cert-name "$CERT_NAME"
      --agree-tos --non-interactive)
if [ "${ACME_STAGING:-0}" = "1" ]; then
  args+=(--staging)
  echo "    режим staging (сертификат не будет доверенным)"
fi
if [ -n "$ACME_EMAIL" ]; then
  args+=(-m "$ACME_EMAIL" --no-eff-email)
else
  args+=(--register-unsafely-without-email)
fi
for domain in "${DOMAINS[@]}"; do
  args+=(-d "$domain")
done
compose run --rm certbot "${args[@]}"

echo "==> Перезагрузка nginx с новым сертификатом"
compose exec -T nginx nginx -s reload

echo "==> Готово. Проверки:"
echo "    curl -I https://uyutengels.ru/"
echo "    curl -s  https://uyutengels.ru/api/health"
echo "    curl -I http://uyutengels.ru/   # 301 → https"
