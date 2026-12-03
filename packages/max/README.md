# Пакет max: клиент и доставка в MAX Bot API.

- `src/constants.js` — общие ограничения MAX (длина текста).
- `src/config.js` — MAX-часть env (`MAX_BOT_TOKEN`, `MAX_CHAT_ID`, лимиты),
  общая для API и worker.
- `src/client.js` — HTTP-клиент MAX: очередь 2 msg/s, таймаут, классификация
  кодов, логи без текста и секретов.
- `src/message.js` — текст заявки, смены статуса и алерта; общий формат для
  API и worker.
- `src/delivery.js` — адаптер outbox: событие → заявка из БД → текст → MAX,
  in-memory dedupe по `dedupeKey`.

Пакет зависит от `packages/core` (время, контракт заявки, репозиторий
заявок, каталог событий), но `packages/core` от MAX не зависит.
