#!/usr/bin/env python3
"""Статический каталог мастер-классов.

Источник истины — content/workshops.json. Скрипт:
  1) рендерит карточки в apps/web/index.html между маркерами <!--@catalog:start/end-->;
  2) рендерит панель фильтра между <!--@filters:start/end--> перед #cards;
  3) запускает wire-adapted-images.py, чтобы карточки получили <picture>;
  4) пишет apps/web/assets/js/catalog.js для модалки и обновляет ?v=<sha1> в index.html.

Идемпотентен: повторный запуск даёт те же байты. При падении wire index.html
восстанавливается из снимка, чтобы не оставить «голые» JPEG.
"""
import hashlib
import html
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "apps/web"
INDEX = WEB / "index.html"
DATA = ROOT / "content/workshops.json"
MANIFEST = WEB / "assets/img/manifest.json"
CATALOG = WEB / "assets/js/catalog.js"
WIRE = ROOT / "tools/wire-adapted-images.py"

START = "<!--@catalog:start-->"
END = "<!--@catalog:end-->"
FILTERS_START = "<!--@filters:start-->"
FILTERS_END = "<!--@filters:end-->"
GRID_OPEN = '<div class="workshop-grid" id="cards">'
EMPTY_GRID = GRID_OPEN + "</div>"
DEFAULT_FILTER = "newyear"
ALL_LABEL = "Все"
EMPTY_STATE = (
    '<p class="work-empty" id="workEmpty" role="status" aria-live="polite" hidden>\n'
    "Мастер-классы с этим тегом скоро появятся.\n"
    "</p>"
)
BLOCK_RE = re.compile(re.escape(START) + r".*?" + re.escape(END), re.S)
FILTERS_RE = re.compile(re.escape(FILTERS_START) + r".*?" + re.escape(FILTERS_END), re.S)
VERSION_RE = re.compile(r"(assets/js/catalog\.js\?v=)[0-9a-f]+")
FILTER_BUTTON_RE = re.compile(r'<button[^>]*\bclass="work-filter"[^>]*\bdata-filter="([^"]+)"')
DEFAULT_FILTER_RE = re.compile(r'<div[^>]*\bid="workFilters"[^>]*\bdata-default-filter="([^"]+)"')
CARD_TAGS_RE = re.compile(r'<article class="work-card"[^>]*\bdata-tags="([^"]*)"')

REQUIRED = ("slug", "title", "age", "duration", "price", "category", "description", "steps", "result", "image")
TEXT_FIELDS = ("title", "age", "duration", "description", "result", "image")
SLUG_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")


def fail(message):
    print(f"build-catalog: {message}", file=sys.stderr)
    sys.exit(1)


def write_text_atomic(path, text):
    """Пишет через временный файл, чтобы прерывание не оставило половину."""
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def esc(value):
    return html.escape(str(value), quote=True)


def price_text(w):
    value = f"{w['price']:,}".replace(",", "\u00a0")
    if "price_max" in w:
        value += "–" + f"{w['price_max']:,}".replace(",", "\u00a0")
    return value + " ₽"


def card_categories(w):
    return w.get("categories") or [w["category"]]


def card_html(w, index, category_label):
    i = str(index)
    title = w["title"]
    tags = " ".join(card_categories(w))
    return (
        f'<article class="work-card" data-tags="{esc(tags)}">'
        '<div class="work-visual">'
        f'<img src="{esc(w["image"])}" alt="{esc(title)}" loading="lazy" decoding="async"/>'
        f'<span class="work-tag">{esc(category_label)}</span></div>'
        '<div class="work-body">'
        f'<h3>{esc(title)}</h3>'
        f'<div class="meta"><span>{esc(w["age"])}</span><span aria-hidden="true">·</span><span>{esc(w["duration"])}</span></div>'
        f'<p>{esc(w["description"])}</p>'
        '<div class="work-bottom">'
        f'<span class="price">{price_text(w)}</span>'
        '<div class="card-actions">'
        f'<button type="button" class="mini-btn detail" data-i="{i}" aria-label="Подробнее: {esc(title)}">Подробнее</button>'
        f'<button type="button" class="mini-btn primary book" data-i="{i}" aria-label="Записаться: {esc(title)}">Записаться</button>'
        '</div></div></div></article>'
    )


def validate(data, manifest):
    if not isinstance(data.get("categories"), dict) or not data["categories"]:
        fail("categories должен быть непустым объектом")
    categories = data["categories"]
    for key, label in categories.items():
        if not isinstance(key, str) or not SLUG_RE.fullmatch(key):
            fail(f"некорректный ключ категории (нужен slug без пробелов и кавычек): {key!r}")
        if key == "all":
            fail("ключ 'all' зарезервирован для кнопки «Все»")
        if not isinstance(label, str) or not label.strip():
            fail(f"некорректная подпись категории: {key!r}")
    if "newyear" not in categories:
        fail("в categories нет обязательной категории 'newyear'")
    labels = [label.strip() for label in categories.values()]
    if len(labels) != len(set(labels)):
        fail("подписи категорий повторяются")

    workshops = data.get("workshops")
    if not isinstance(workshops, list) or not workshops:
        fail("workshops должен быть непустым массивом")

    seen = set()
    seen_slugs = set()
    for n, w in enumerate(workshops):
        missing = [k for k in REQUIRED if k not in w]
        if missing:
            fail(f"запись {n}: нет полей {missing}")
        if not isinstance(w["slug"], str) or not SLUG_RE.fullmatch(w["slug"]):
            fail(f"запись {n}: некорректный slug {w['slug']!r}")
        if w["slug"] in seen_slugs:
            fail(f"дубль slug: {w['slug']!r}")
        seen_slugs.add(w["slug"])
        for field in TEXT_FIELDS:
            if not isinstance(w[field], str) or not w[field].strip():
                fail(f"запись {n}: {field} должен быть непустой строкой")
        if not isinstance(w["category"], str) or w["category"] not in categories:
            fail(f"запись {n}: неизвестная категория {w['category']!r}")
        if "categories" in w:
            cats = w["categories"]
            if not isinstance(cats, list) or not cats:
                fail(f"запись {n}: categories должен быть непустым массивом")
            if not all(isinstance(c, str) for c in cats):
                fail(f"запись {n}: categories должен содержать только строки")
            if len(cats) != len(set(cats)):
                fail(f"запись {n}: categories не должен содержать дубли")
        else:
            cats = [w["category"]]
        if not all(c in categories for c in cats):
            fail(f"запись {n}: categories должен содержать известные категории")
        if w["category"] not in cats:
            fail(f"запись {n}: categories должен содержать основной category")
        if type(w["price"]) is not int or w["price"] < 0:
            fail(f"запись {n}: price должен быть целым >= 0")
        if "price_max" in w:
            if type(w["price_max"]) is not int or w["price_max"] < w["price"]:
                fail(f"запись {n}: price_max должен быть целым >= price")
        if not isinstance(w["steps"], list) or not w["steps"] or not all(isinstance(s, str) and s.strip() for s in w["steps"]):
            fail(f"запись {n}: steps должен быть непустым массивом строк")
        if w["title"] in seen:
            fail(f"дубль title: {w['title']!r}")
        seen.add(w["title"])
        entry = manifest.get(w["image"])
        if not entry:
            fail(f"запись {n}: {w['image']} нет в assets/img/manifest.json")
        # Исходники в репозитории не хранятся — проверяем собранное превью.
        grid = entry.get("grid") or []
        if not grid or not (WEB / grid[0]["webp"]["path"]).is_file():
            fail(f"запись {n}: нет превью для {w['image']} — запустите build-adapted-images.py")
    return workshops, categories


def filter_keys(workshops):
    """Ключи кнопок: newyear → первые теги → остальные теги → all."""
    keys = ["newyear"]
    seen = set(keys)
    for w in workshops:
        first = card_categories(w)[0]
        if first not in seen:
            seen.add(first)
            keys.append(first)
    for w in workshops:
        for key in card_categories(w):
            if key not in seen:
                seen.add(key)
                keys.append(key)
    keys.append("all")
    return keys


def filters_html(categories, workshops):
    labels = {**categories, "all": ALL_LABEL}
    buttons = "".join(
        f'<button type="button" class="work-filter" data-filter="{esc(key)}" '
        f'aria-controls="cards" aria-pressed="false">{esc(labels[key])}</button>'
        for key in filter_keys(workshops)
    )
    return (
        f"{FILTERS_START}\n"
        f'<div class="work-filters" id="workFilters" role="group" '
        f'aria-label="Фильтр мастер-классов" data-default-filter="{DEFAULT_FILTER}" hidden>'
        f"{buttons}"
        '<p class="visually-hidden" id="workFilterStatus" role="status" aria-live="polite"></p>'
        f"</div>\n"
        f"{FILTERS_END}"
    )


def check_invariants(text, workshops, categories):
    """Инварианты сгенерированной разметки; падение откатывает index.html."""
    if text.count('id="cards"') != 1:
        raise RuntimeError('в index.html должен быть ровно один id="cards"')
    if text.count('class="workshop-grid"') != 1:
        raise RuntimeError('в index.html должен быть ровно один .workshop-grid (без вложенных)')
    if text.count('id="workFilters"') != 1:
        raise RuntimeError('в index.html должен быть ровно один id="workFilters"')
    if text.count('id="workEmpty"') != 1:
        raise RuntimeError('в index.html должен быть ровно один id="workEmpty"')
    if text.count('id="workFilterStatus"') != 1:
        raise RuntimeError('в index.html должен быть ровно один id="workFilterStatus"')
    if text.index('id="workFilters"') > text.index('id="cards"'):
        raise RuntimeError("#workFilters должен находиться до #cards")
    if not re.search(r'<div[^>]*\bid="workFilters"[^>]*\bhidden\b', text):
        raise RuntimeError("панель фильтра должна быть скрыта атрибутом hidden")
    if not re.search(r'<p[^>]*\bid="workEmpty"[^>]*\bhidden\b', text):
        raise RuntimeError("заглушка должна быть скрыта атрибутом hidden")
    if not (text.index('id="cards"') < text.index('id="workEmpty"') < text.index(END)):
        raise RuntimeError("#workEmpty должен находиться внутри @catalog-блока")

    defaults = DEFAULT_FILTER_RE.findall(text)
    if len(defaults) != 1:
        raise RuntimeError(f"ожидался один data-default-filter, найдено {len(defaults)}")
    if defaults[0] != "all" and defaults[0] not in categories:
        raise RuntimeError(f"неизвестный data-default-filter: {defaults[0]!r}")

    buttons = FILTER_BUTTON_RE.findall(text)
    if len(buttons) != len(set(buttons)):
        raise RuntimeError("ключи кнопок фильтра повторяются")
    if not buttons or buttons[0] != "newyear":
        raise RuntimeError("первая кнопка фильтра должна быть newyear")
    if buttons[-1] != "all":
        raise RuntimeError("последняя кнопка фильтра должна быть all")
    if defaults[0] not in buttons:
        raise RuntimeError(f"для data-default-filter нет кнопки: {defaults[0]!r}")

    expected_keys = set(filter_keys(workshops))
    if set(buttons) != expected_keys:
        raise RuntimeError(
            f"кнопки не совпадают с тегами карточек: {sorted(set(buttons))} != {sorted(expected_keys)}"
        )

    expected_tags = [" ".join(card_categories(w)) for w in workshops]
    if CARD_TAGS_RE.findall(text) != expected_tags:
        raise RuntimeError("data-tags карточек не совпадают с categories")

    if 'aria-pressed="true"' in text:
        raise RuntimeError('на сервере не должно быть aria-pressed="true"')


def catalog_js(workshops):
    payload = json.dumps(workshops, ensure_ascii=False, separators=(",", ":"))
    payload = payload.replace("</", "<\\/").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    return (
        "// Автогенерат tools/build-catalog.py — руками не править, перезапустить скрипт.\n"
        f"window.WORKSHOPS={payload};\n"
    )


def main():
    data = json.loads(DATA.read_text(encoding="utf-8"))
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    workshops, categories = validate(data, manifest)

    cards = "\n".join(
        card_html(w, i, categories[(w.get("categories") or [w["category"]])[0]])
        for i, w in enumerate(workshops)
    )

    source = INDEX.read_text(encoding="utf-8")
    snapshot = source
    catalog_snapshot = CATALOG.read_text(encoding="utf-8") if CATALOG.exists() else None

    catalog = f"{START}\n{cards}\n{EMPTY_STATE}\n{END}"
    if BLOCK_RE.search(source):
        updated = BLOCK_RE.sub(lambda _: catalog, source, count=1)
    elif EMPTY_GRID in source:
        updated = source.replace(EMPTY_GRID, f"{GRID_OPEN}{catalog}</div>", 1)
    else:
        fail("в index.html нет ни пустого #cards, ни маркеров <!--@catalog:start/end-->")

    filters = filters_html(categories, workshops)
    if FILTERS_RE.search(updated):
        updated = FILTERS_RE.sub(lambda _: filters, updated, count=1)
    elif GRID_OPEN in updated:
        updated = updated.replace(GRID_OPEN, f"{filters}\n{GRID_OPEN}", 1)
    else:
        fail("в index.html нет #cards, чтобы вставить фильтр")

    # Маркеры вне блока — сколько <picture> было до карточек (14). После wire
    # должно стать ровно столько же + число карточек.
    outside = BLOCK_RE.sub("", snapshot, count=1)
    expected_pictures = outside.count("<!--@adapted") + len(workshops)

    try:
        write_text_atomic(INDEX, updated)
        subprocess.run([sys.executable, str(WIRE)], check=True)
        wired = INDEX.read_text(encoding="utf-8")
        got = wired.count("<!--@adapted")
        if got != expected_pictures:
            raise RuntimeError(f"после wire {got} <picture>, ожидалось {expected_pictures}")

        js = catalog_js(workshops)
        version = hashlib.sha1(js.encode("utf-8")).hexdigest()[:8]
        if not VERSION_RE.search(wired):
            raise RuntimeError("в index.html не найдена строка assets/js/catalog.js?v=…")
        wired = VERSION_RE.sub(lambda m: m.group(1) + version, wired)
        write_text_atomic(CATALOG, js)
        write_text_atomic(INDEX, wired)
        check_invariants(wired, workshops, categories)
    except Exception as exc:  # noqa: BLE001 — откатываем index.html и catalog.js
        write_text_atomic(INDEX, snapshot)
        if catalog_snapshot is None:
            CATALOG.unlink(missing_ok=True)
        else:
            write_text_atomic(CATALOG, catalog_snapshot)
        print(f"build-catalog: откат index.html и catalog.js: {exc}", file=sys.stderr)
        sys.exit(1)

    size = INDEX.stat().st_size
    print(f"карточек: {len(workshops)}; <picture>: {expected_pictures}; "
          f"catalog.js: {len(js.encode('utf-8'))} Б, ?v={version}; index.html: {size} Б")


if __name__ == "__main__":
    main()
