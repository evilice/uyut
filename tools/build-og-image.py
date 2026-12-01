#!/usr/bin/env python3
"""
Превью ссылки для мессенджеров: og:image 1200×630.

Источник — та же фотография входа в мастерскую, что и в блоке «Наш вход»
(apps/web/assets/about/entrance.jpg): на ней уже есть вывеска «УЮТ · мастерская
творчества · мастер-классы / праздники / творческие встречи», то есть текст для
превью не нужно рисовать поверх картинки.

Почему именно эта фотография: Telegram, WhatsApp и VK показывают превью из og:image
и не читают srcset, поэтому адаптивные варианты из apps/web/assets/img/* здесь не подходят.
Фото реального места убедительнее карточки с логотипом, а исходник 1920×1440 —
горизонтальный кадр входа, который хорошо ложится в 1200×630.

Кроп: полоса 1920×1008 от y=180 — вывеска целиком, козырёк, дверь и ограждение.
Даунскейл 1920 → 1200, поэтому JPEG q88.

Выход: apps/web/assets/img/og/og-1200x630-entrance.jpg (единственный jpg в assets/img намеренно:
og:image обязан быть одним обычным файлом). Каталог не трогается build-adapted-images.py.

Запускать после замены фотографии входа: python3 tools/build-og-image.py
"""
import os
from pathlib import Path

from PIL import Image, ImageOps

ROOT = str(Path(__file__).resolve().parents[1])
WEB = os.path.join(ROOT, "apps/web")
SRC = "assets/about/entrance.jpg"
OUT = "assets/img/og/og-1200x630-entrance.jpg"
SIZE = (1200, 630)
TOP = 180          # замеренная полоса кропа, см. docstring
QUALITY = 88


def main():
    src = ImageOps.exif_transpose(Image.open(os.path.join(WEB, SRC))).convert("RGB")
    crop_h = round(src.width * SIZE[1] / SIZE[0])
    if TOP + crop_h > src.height:
        raise SystemExit(f"кроп {TOP}+{crop_h} не влезает в высоту {src.height}")
    im = src.crop((0, TOP, src.width, TOP + crop_h)).resize(SIZE, Image.LANCZOS)

    path = os.path.join(WEB, OUT)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    im.save(path, "JPEG", quality=QUALITY, optimize=True, progressive=True)
    print(f"{OUT}: {SIZE[0]}×{SIZE[1]}, {os.path.getsize(path) / 1024:.1f} КБ")


if __name__ == "__main__":
    main()
