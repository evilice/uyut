# Образ сайта «УЮТ»: Node отдаёт статику и /api, nginx проксирует.
# В образ попадают apps/web, apps/api, apps/worker, packages/core (домен,
# БД, миграции) и packages/max (клиент MAX) — секретов, тестов и
# документации внутри нет. CA Минцифры монтируется compose'ом (certs/ в git нет).
FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY packages/core ./packages/core
COPY packages/max ./packages/max
COPY apps/api ./apps/api
COPY apps/worker ./apps/worker
COPY apps/web/ ./public/
COPY content ./content

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    PUBLIC_DIR=/app/public

USER node
EXPOSE 3000
CMD ["node", "apps/api/index.js"]
