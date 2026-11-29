# Образ сайта «УЮТ» (B9): Node отдаёт статику и /api (B3), nginx проксирует.
# В образ попадают только публичные файлы и server/*.js — секретов, PHP,
# тестов и документации внутри нет. CA Минцифры монтируется compose'ом (certs/ в git нет).
FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server/*.js ./server/
COPY index.html consent.html privacy.html user-agreement.html \
     favicon.ico favicon-32.png apple-touch-icon.png robots.txt sitemap.xml ./public/
COPY assets/ ./public/assets/

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    PUBLIC_DIR=/app/public

USER node
EXPOSE 3000
CMD ["node", "server/index.js"]