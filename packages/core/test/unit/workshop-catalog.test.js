import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildCatalogServices,
  parseDurationMinutes,
} from '../../src/domain/workshop-catalog.js';

const catalog = JSON.parse(
  await readFile(new URL('../../../../content/workshops.json', import.meta.url), 'utf8'),
);

test('parseDurationMinutes: запятая, дефис и диапазон дают верхнюю границу', () => {
  const cases = [
    ['1 час', 60],
    ['1,5 часа', 90],
    ['2 часа', 120],
    ['2,5 часа', 150],
    ['1–1,5 часа', 90],
    ['1,5–2 часа', 120],
    ['2–2,5 часа', 150],
    ['1-1,5 часа', 90],
    [' 2,5 часа ', 150],
  ];

  for (const [value, expected] of cases) {
    assert.equal(parseDurationMinutes(value), expected, value);
  }
});

test('parseDurationMinutes: некорректная длительность — ошибка с исходным текстом', () => {
  const invalid = ['', 'два часа', '1,5', '0 часов', '-1 час', '1,5-', null, 150];

  for (const value of invalid) {
    assert.throws(
      () => parseDurationMinutes(value),
      (error) => String(error.message).includes(String(value)),
      String(value),
    );
  }
});

test('buildCatalogServices: 32 мастер-класса и две служебные услуги', () => {
  const services = buildCatalogServices(catalog);

  assert.equal(services.length, catalog.workshops.length + 2);
  assert.equal(new Set(services.map((service) => service.slug)).size, services.length);

  const bySlug = new Map(services.map((service) => [service.slug, service]));
  for (const workshop of catalog.workshops) {
    const service = bySlug.get(workshop.slug);
    assert.ok(service, workshop.slug);
    assert.equal(service.title, workshop.title);
    assert.equal(service.kind, 'workshop');
    assert.equal(service.durationMin, parseDurationMinutes(workshop.duration));
    assert.equal(service.price, workshop.price_max ?? workshop.price);
    assert.deepEqual(
      [service.capacityMin, service.capacityMax],
      [1, 25],
      workshop.slug,
    );
    assert.deepEqual([service.bufferBeforeMin, service.bufferAfterMin], [30, 30]);
    assert.equal(service.requiresAddress, false);
    assert.match(service.slug, /^[a-z0-9][a-z0-9-]*$/);
  }

  assert.deepEqual(bySlug.get('event'), {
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
  assert.deepEqual(bySlug.get('offsite'), {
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
});

test('buildCatalogServices: slug остаётся при переименовании title', () => {
  const renamed = structuredClone(catalog);
  renamed.workshops[0].title = 'Новое название';

  const [service] = buildCatalogServices(renamed);
  assert.equal(service.slug, catalog.workshops[0].slug);
  assert.equal(service.title, 'Новое название');
});

test('buildCatalogServices: дубль slug, дубль title и пустые поля отклоняются', () => {
  const duplicateSlug = structuredClone(catalog);
  duplicateSlug.workshops[1].slug = duplicateSlug.workshops[0].slug;
  assert.throws(() => buildCatalogServices(duplicateSlug), /slug/i);

  const duplicateTitle = structuredClone(catalog);
  duplicateTitle.workshops[1].title = duplicateTitle.workshops[0].title;
  assert.throws(() => buildCatalogServices(duplicateTitle), /title|назван/i);

  const emptyTitle = structuredClone(catalog);
  emptyTitle.workshops[0].title = '  ';
  assert.throws(() => buildCatalogServices(emptyTitle), /title|назван/i);

  const reservedSlug = structuredClone(catalog);
  reservedSlug.workshops[0].slug = 'event';
  assert.throws(() => buildCatalogServices(reservedSlug), /slug/i);

  const reservedTitle = structuredClone(catalog);
  reservedTitle.workshops[0].title = 'Мероприятие';
  assert.throws(() => buildCatalogServices(reservedTitle), /title|назван/i);

  const emptyCatalog = { workshops: [] };
  assert.throws(() => buildCatalogServices(emptyCatalog), /workshops/i);

  const badPrice = structuredClone(catalog);
  badPrice.workshops[0].price = -1;
  assert.throws(() => buildCatalogServices(badPrice), /price|цен/i);

  const badPriceMax = structuredClone(catalog);
  badPriceMax.workshops[0].price_max = badPriceMax.workshops[0].price - 1;
  assert.throws(() => buildCatalogServices(badPriceMax), /price_max/i);

  const badDuration = structuredClone(catalog);
  badDuration.workshops[0].duration = 'скоро';
  assert.throws(() => buildCatalogServices(badDuration), /скоро/);
});
