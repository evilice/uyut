// US-24/T-01: текст, на который ссылается активная версия согласия, должен
// совпадать с опубликованным /consent.html. Иначе заявка сохранит версию,
// под которой клиент видел другой текст.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  createTestPool,
  resetAndMigrate,
} from '../../../../packages/core/test/helpers/db.js';

const pool = createTestPool();

after(async () => {
  await pool.end();
});

function visibleText(html) {
  const main = html.match(/<main[^>]*>([\s\S]*?)<\/main>/i)?.[1] ?? '';
  return main
    // Плашка «архивная копия» есть только у сохранённой версии.
    .replace(/<div class="note"[\s\S]*?<\/div>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

test('копия активной редакции совпадает по тексту с consent.html', async () => {
  await resetAndMigrate(pool);

  const { rows } = await pool.query(
    `SELECT document_url
       FROM consent_versions
      ORDER BY approved_at DESC, version DESC
      LIMIT 1`,
  );
  assert.equal(rows.length, 1);
  const documentUrl = rows[0].document_url;
  assert.match(documentUrl, /^\/consent-\d{4}-\d{2}-\d{2}\.html$/);

  const root = path.resolve('apps/web');
  const current = await readFile(path.join(root, 'consent.html'), 'utf8');
  const archived = await readFile(path.join(root, documentUrl), 'utf8');
  const archivedText = visibleText(archived);
  assert.ok(archivedText.includes('Редакция от 6 декабря 2026 года.'), 'текст копии не пуст');
  assert.equal(archivedText, visibleText(current));

  // Старая редакция остаётся доступной и отличается от действующей.
  const previous = await readFile(path.join(root, 'consent-2026-11-29.html'), 'utf8');
  const previousText = visibleText(previous);
  assert.ok(previousText.includes('Редакция от 29 ноября 2026 года.'));
  assert.notEqual(previousText, archivedText);
});
