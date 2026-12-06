#!/usr/bin/env bash
# Продление сертификата Let's Encrypt и перезагрузка nginx.
# Запускать по cron на хосте (см. docs/deploy.md):
#   17 3 * * * flock -n /tmp/uyut-cert.lock /srv/uyut/deploy/renew-cert.sh >> /var/log/uyut-cert.log 2>&1
set -euo pipefail

cd "$(dirname "$0")/.."

docker compose run --rm certbot renew --webroot -w /var/www/certbot --quiet
docker compose exec -T nginx nginx -s reload
