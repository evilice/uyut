// Стартовый каталог услуг US-01/T-04: разбор `content/workshops.json`.
//
// `duration` в источнике — человеческий текст («2,5 часа», «1–1,5 часа»).
// В БД хранится верхняя граница диапазона в минутах: клиент должен успеть
// получить всё, что обещает описание.
//
// `slug` — стабильный ключ услуги, он лежит в самом JSON и не выводится из
// заголовка: переименование title не должно создавать новую услугу.

export const RESERVED_SERVICE_SLUGS = Object.freeze(['event', 'offsite']);

export const WORKSHOP_SERVICE_RULES = Object.freeze({
  kind: 'workshop',
  capacityMin: 1,
  capacityMax: 25,
  bufferBeforeMin: 30,
  bufferAfterMin: 30,
  requiresAddress: false,
});

export const EVENT_SERVICE = Object.freeze({
  slug: 'event',
  title: 'Мероприятие',
  kind: 'event',
  durationMin: 120,
  capacityMin: 1,
  capacityMax: 25,
  bufferBeforeMin: 0,
  bufferAfterMin: 0,
  price: 0,
  requiresAddress: false,
});

export const OFFSITE_SERVICE = Object.freeze({
  slug: 'offsite',
  title: 'Выездной мастер-класс',
  kind: 'offsite',
  durationMin: 120,
  capacityMin: 1,
  capacityMax: 25,
  bufferBeforeMin: 60,
  bufferAfterMin: 60,
  price: 0,
  requiresAddress: true,
});

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const DURATION_RE = /^(?:\d+(?:[.,]\d+)?\s*-\s*)?\d+(?:[.,]\d+)?\s*час(?:а|ов)?$/i;

function durationError(value) {
  return new TypeError(
    `workshop-catalog: некорректная длительность "${String(value)}", ожидается "2,5 часа" или "1–1,5 часа".`,
  );
}

function decimal(value) {
  return Number(String(value).replace(',', '.'));
}

// Верхняя граница диапазона: «1–1,5 часа» → 90, «2,5 часа» → 150.
export function parseDurationMinutes(value) {
  if (typeof value !== 'string') throw durationError(value);
  const text = value.trim().replace(/[–—−]/g, '-');
  if (!DURATION_RE.test(text)) throw durationError(value);

  const hours = text.match(/\d+(?:[.,]\d+)?/g);
  const minutes = decimal(hours[hours.length - 1]) * 60;
  if (!Number.isInteger(minutes) || minutes <= 0) throw durationError(value);
  return minutes;
}

function assertWorkshop(workshop) {
  if (!workshop || typeof workshop !== 'object') {
    throw new TypeError('workshop-catalog: элемент workshops должен быть объектом.');
  }
  if (typeof workshop.slug !== 'string' || !SLUG_RE.test(workshop.slug)) {
    throw new TypeError(
      `workshop-catalog: некорректный slug "${String(workshop.slug)}" у мастер-класса.`,
    );
  }
  if (typeof workshop.title !== 'string' || workshop.title.trim() === '') {
    throw new TypeError(`workshop-catalog: у услуги ${workshop.slug} пустой title.`);
  }
  if (!Number.isFinite(workshop.price) || workshop.price < 0) {
    throw new TypeError(
      `workshop-catalog: у услуги ${workshop.slug} некорректная цена "${String(workshop.price)}".`,
    );
  }
  if (
    workshop.price_max !== undefined &&
    (!Number.isFinite(workshop.price_max) || workshop.price_max < workshop.price)
  ) {
    throw new TypeError(
      `workshop-catalog: у услуги ${workshop.slug} некорректная цена price_max "${String(workshop.price_max)}".`,
    );
  }
}

// Один и тот же каталог всегда даёт один и тот же список услуг в том же
// порядке: мастер-классы из JSON, затем мероприятие и выезд.
export function buildCatalogServices(catalog) {
  if (!catalog || !Array.isArray(catalog.workshops) || catalog.workshops.length === 0) {
    throw new TypeError('workshop-catalog: ожидается непустой массив workshops.');
  }

  const seenSlugs = new Set(RESERVED_SERVICE_SLUGS);
  const seenTitles = new Set([EVENT_SERVICE.title, OFFSITE_SERVICE.title]);
  const services = [];

  for (const workshop of catalog.workshops) {
    assertWorkshop(workshop);
    if (seenSlugs.has(workshop.slug)) {
      throw new TypeError(`workshop-catalog: дубль slug "${workshop.slug}".`);
    }
    if (seenTitles.has(workshop.title)) {
      throw new TypeError(`workshop-catalog: дубль title "${workshop.title}".`);
    }
    seenSlugs.add(workshop.slug);
    seenTitles.add(workshop.title);

    services.push({
      slug: workshop.slug,
      title: workshop.title,
      ...WORKSHOP_SERVICE_RULES,
      durationMin: parseDurationMinutes(workshop.duration),
      // Длительность — верхняя граница диапазона, поэтому и цена — верхняя:
      // «1,5–2 часа, 1 300–1 500 ₽» даёт 120 минут и 1 500 ₽.
      price: workshop.price_max ?? workshop.price,
    });
  }

  services.push({ ...EVENT_SERVICE }, { ...OFFSITE_SERVICE });
  return services;
}
