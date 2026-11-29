#!/usr/bin/env python3
"""Временный dev-сервер для формы до появления Node API (B1-B3).

Отдаёт статику и POST /api/feedback. Удалить после подключения реального
сервера. Режим ответа задаётся query-параметром формы:

    /api/feedback                -> успех
    /api/feedback?mock=422       -> ошибка валидации телефона
    /api/feedback?mock=429       -> rate limit
    /api/feedback?mock=503       -> доставка не настроена
    /api/feedback?mock=timeout   -> зависание (клиент должен прервать за 25 с)

Пример ручной проверки: открыть консоль и выполнить
    document.getElementById('modalForm').action = '/api/feedback?mock=422';

Запуск: python3 tools/mock-feedback.py
"""
import json
import os
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HOST = "127.0.0.1"
PORT = int(os.environ.get("PORT", "8899"))
MAX_BODY = 64 * 1024


class Handler(SimpleHTTPRequestHandler):
    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/health":
            self.send_json(200, {"success": True, "message": "ok"})
            return
        if parsed.path.startswith("/api/"):
            self.send_json(404, {"success": False, "message": "Не найдено."})
            return
        super().do_GET()

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path != "/api/feedback":
            self.send_json(404, {"success": False, "message": "Не найдено."})
            return

        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY:
            self.send_json(413, {"success": False, "message": "Слишком большой запрос."})
            return

        try:
            payload = json.loads(self.rfile.read(length))
        except (json.JSONDecodeError, UnicodeDecodeError):
            self.send_json(400, {"success": False, "message": "Некорректные данные формы."})
            return
        if not isinstance(payload, dict):
            self.send_json(400, {"success": False, "message": "Некорректные данные формы."})
            return

        mode = (parse_qs(parsed.query).get("mock") or ["success"])[0]
        print(
            "[mock] formType=%s mode=%s keys=%s"
            % (payload.get("formType"), mode, ",".join(payload)),
            flush=True,
        )

        if mode == "timeout":
            time.sleep(30)
            self.send_json(200, {"success": True, "message": "Заявка передана оператору."})
            return
        if mode == "422":
            self.send_json(422, {
                "success": False,
                "message": "Укажите корректный номер телефона.",
                "field": "phone",
            })
            return
        if mode == "429":
            self.send_json(429, {
                "success": False,
                "message": "Слишком много заявок. Попробуйте позже или позвоните в мастерскую.",
            })
            return
        if mode == "503":
            self.send_json(503, {
                "success": False,
                "message": "Отправка заявок пока не настроена. Пожалуйста, позвоните в мастерскую.",
            })
            return

        time.sleep(0.6)
        self.send_json(200, {"success": True, "message": "Заявка передана оператору."})

    def send_json(self, status, data):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except BrokenPipeError:
            pass

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"mock feedback: http://{HOST}:{PORT}/  (Ctrl+C — остановить)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
