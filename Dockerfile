# Образ сайта «УЮТ»: Node отдаёт статику и /api, nginx проксирует.
# В образ попадают только публичные файлы apps/web и apps/api/*.js — секретов,
# тестов и документации внутри нет. CA Минцифры монтируется compose'ом
# (certs/ в git нет).
FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY apps/api/*.js ./server/
COPY apps/web/ ./public/

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    PUBLIC_DIR=/app/public

USER node
EXPOSE 3000
CMD ["node", "server/index.js"]
