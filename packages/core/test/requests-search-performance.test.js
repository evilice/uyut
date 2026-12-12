// Performance-проверки поиска (US-02/T-06): 100k заявок, индексные планы
// без Seq Scan по requests и бюджет времени. Запуск: npm run test:db.
// Планы проверяются EXPLAIN без ANALYZE на тех же SQL, что строит
// репозиторий: тест не зависит от прогрева кэша, бюджет — от живого прогона.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { buildSearchCountQuery, buildSearchQuery } from '../src/db/requests.js';
import { normalizeSearchQuery } from '../src/domain/request-search.js';
import { searchRequests } from '../src/services/request-search.js';
import { createTestPool, resetAndMigrate } from './helpers/db.js';
import { SEEDED_CONSENT_VERSION } from './helpers/consent.js';

const pool = createTestPool();
const ROWS = 100_000;
// Бюджет щедрый для CI-диска; локально запросы занимают единицы мс.
const BUDGET_MS = 500;

after(async () => {
  await pool.end();
});

// Данные сеются один раз на файл: оба теста только читают.
async function seedLargeDataset() {
  await resetAndMigrate(pool);
  await pool.query(
    `INSERT INTO requests (
       source, form_type, status, client_name, contact_type, contact_value,
       consent_version, desired_start_at, people, dedupe_hint, created_at
     )
     SELECT
       CASE WHEN g % 2 = 0 THEN 'site' ELSE 'admin' END,
       CASE WHEN g % 3 = 0 THEN 'event' ELSE 'booking' END,
       (ARRAY['new','conflict','pending','confirmed','declined','cancelled','completed','no_show'])[1 + g % 8],
       'Клиент ' || g,
       'phone',
       '+7 (908) ' || lpad((g % 1000)::text, 3, '0')
         || '-' || lpad(((g / 1000) % 100)::text, 2, '0')
         || '-' || lpad((g / 100000)::text, 2, '0'),
       $1,
       CASE WHEN g % 4 = 0 THEN now() + ((g % 30) || ' days')::interval ELSE NULL END,
       1 + g % 8,
       CASE WHEN g % 100 = 0 THEN 'possible_duplicate' ELSE NULL END,
       now() - ((g % 365) || ' days')::interval - ((g % 86400) || ' seconds')::interval
     FROM generate_series(1, $2) AS g`,
    [SEEDED_CONSENT_VERSION, ROWS],
  );
  // VACUUM ставит visibility map: без него count(*) не может index-only scan
  // и планировщик выбрал бы Seq Scan на свежей таблице.
  await pool.query('VACUUM ANALYZE requests');
}

before(seedLargeDataset);

async function explainPlan(builder, query) {
  const { text, params } = builder(query);
  const { rows } = await pool.query(`EXPLAIN (FORMAT JSON) ${text}`, params);
  return JSON.stringify(rows[0]['QUERY PLAN']);
}

function assertIndexPlan(plan, label) {
  assert.equal(
    plan.includes('Seq Scan on requests'),
    false,
    `${label}: план не должен сканировать requests целиком: ${plan.slice(0, 400)}`,
  );
}

async function timedSearch(input, label) {
  const started = performance.now();
  const result = await searchRequests(input, { pool });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < BUDGET_MS, `${label}: ${elapsed.toFixed(1)} мс >= ${BUDGET_MS} мс`);
  return result;
}

test('100k заявок: поиск по номеру, контакту, имени и датам — индексный, в бюджете', async () => {
  const scenarios = [
    {
      label: 'номер',
      input: { number: '50000' },
      expectedTotal: 1,
    },
    {
      label: 'телефон целиком (сырой ввод)',
      input: { contact: '89085005000' },
      expectedTotal: 1,
    },
    {
      label: 'часть телефона',
      input: { contact: '500-50' },
      expectedTotal: 1,
    },
    {
      label: 'имя (триграммы)',
      input: { name: 'Клиент 77777' },
      expectedTotal: 1,
    },
    {
      label: 'статус + узкий диапазон создания',
      input: {
        statuses: ['conflict'],
        createdFrom: new Date(Date.now() - 2 * 86400_000).toISOString(),
        createdTo: new Date(Date.now() - 86400_000).toISOString(),
      },
    },
    {
      label: 'желаемый старт (частичный индекс)',
      input: {
        desiredFrom: new Date(Date.now() + 86400_000).toISOString(),
        desiredTo: new Date(Date.now() + 3 * 86400_000).toISOString(),
      },
    },
  ];

  for (const { label, input, expectedTotal } of scenarios) {
    const query = normalizeSearchQuery(input);
    assertIndexPlan(await explainPlan(buildSearchQuery, query), `${label}: страница`);
    assertIndexPlan(await explainPlan(buildSearchCountQuery, query), `${label}: count`);
    const result = await timedSearch(input, label);
    if (expectedTotal !== undefined) {
      assert.equal(result.total, expectedTotal, label);
      assert.equal(result.items.length, expectedTotal, label);
    }
  }
});

test('100k заявок: лента без фильтров и глубокая страница — индексная сортировка', async () => {
  const firstPage = normalizeSearchQuery({});
  assertIndexPlan(await explainPlan(buildSearchQuery, firstPage), 'лента: страница');
  assertIndexPlan(await explainPlan(buildSearchCountQuery, firstPage), 'лента: count');
  const result = await timedSearch({}, 'лента без фильтров');
  assert.equal(result.total, ROWS);
  assert.equal(result.items.length, 20);
  // Сортировка стабильна: новые сверху.
  const dates = result.items.map((item) => item.createdAt);
  const sorted = [...dates].sort().reverse();
  assert.deepEqual(dates, sorted);

  const deep = normalizeSearchQuery({ offset: 9980, limit: 20 });
  assertIndexPlan(await explainPlan(buildSearchQuery, deep), 'глубокая страница');
  const deepResult = await timedSearch({ offset: 9980, limit: 20 }, 'глубокая страница');
  assert.equal(deepResult.items.length, 20);
  assert.equal(deepResult.total, ROWS);
});
