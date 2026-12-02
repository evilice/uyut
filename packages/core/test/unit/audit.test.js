import { test } from 'node:test';
import assert from 'node:assert/strict';

import { appendAudit } from '../../src/db/audit.js';

const fakeClient = {
  query() {
    throw new Error('query не должен вызываться при ошибке валидации');
  },
};

test('appendAudit требует source из разрешённого набора', async () => {
  await assert.rejects(
    () => appendAudit(fakeClient, { source: 'web', action: 'x', entityType: 'service' }),
    /source должен быть одним из/,
  );
});

test('appendAudit требует непустые обязательные поля', async () => {
  await assert.rejects(
    () => appendAudit(fakeClient, { source: 'system', action: '', entityType: 'service' }),
    /action/,
  );
  await assert.rejects(
    () => appendAudit(fakeClient, { source: 'system', action: 'x', entityType: ' ' }),
    /entityType/,
  );
  await assert.rejects(
    () => appendAudit(fakeClient, { actor: '', source: 'system', action: 'x', entityType: 'service' }),
    /actor/,
  );
});

test('appendAudit не принимает строку в before/after', async () => {
  await assert.rejects(
    () =>
      appendAudit(fakeClient, {
        source: 'system',
        action: 'x',
        entityType: 'service',
        before: 'телефон клиента',
      }),
    /before должно быть объектом/,
  );
});

test('appendAudit требует actor для несистемных источников', async () => {
  await assert.rejects(
    () => appendAudit(fakeClient, { source: 'admin_ui', action: 'x', entityType: 'service' }),
    /actor/,
  );
});

test('appendAudit отклоняет пул вместо клиента транзакции', async () => {
  const poolLike = { connect() {}, query() {} };
  await assert.rejects(
    () => appendAudit(poolLike, { source: 'system', action: 'x', entityType: 'service' }),
    /пул/,
  );
});

test('appendAudit требует клиент транзакции', async () => {
  await assert.rejects(() => appendAudit(null, {}), /клиент транзакции/);
});
