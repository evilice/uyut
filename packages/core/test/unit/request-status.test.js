// Unit-проверки домена статусов заявки (US-02/T-04) без БД: полная матрица,
// финальные статусы, повтор в тот же статус и маскирование ПДн в причине.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  FINAL_REQUEST_STATUSES,
  REQUEST_STATUSES,
  STATUS_TRANSITION,
  classifyStatusTransition,
  sanitizeHistoryReason,
} from '../../src/domain/request-status.js';

const ALLOWED = {
  new: ['pending', 'conflict', 'declined'],
  pending: ['confirmed', 'declined', 'cancelled', 'conflict'],
  conflict: ['pending', 'declined', 'cancelled'],
  confirmed: ['completed', 'no_show', 'cancelled'],
  declined: [],
  cancelled: [],
  completed: [],
  no_show: [],
};

test('матрица переходов: разрешены только переходы из README', () => {
  for (const from of REQUEST_STATUSES) {
    for (const to of REQUEST_STATUSES) {
      const expected = from === to
        ? STATUS_TRANSITION.NOOP
        : ALLOWED[from].includes(to)
          ? STATUS_TRANSITION.ALLOWED
          : STATUS_TRANSITION.INVALID;
      assert.equal(
        classifyStatusTransition(from, to),
        expected,
        `${from} → ${to}`,
      );
    }
  }
});

test('неизвестные статусы и финальные записи не дают переходов', () => {
  assert.equal(classifyStatusTransition('new', 'done'), STATUS_TRANSITION.INVALID);
  assert.equal(classifyStatusTransition('done', 'new'), STATUS_TRANSITION.INVALID);
  assert.equal(classifyStatusTransition(undefined, 'new'), STATUS_TRANSITION.INVALID);

  for (const finalStatus of FINAL_REQUEST_STATUSES) {
    for (const to of REQUEST_STATUSES) {
      if (to === finalStatus) continue;
      assert.equal(
        classifyStatusTransition(finalStatus, to),
        STATUS_TRANSITION.INVALID,
        `${finalStatus} → ${to} должен быть запрещён`,
      );
    }
  }
});

test('повтор в тот же статус классифицируется как no-op', () => {
  for (const status of REQUEST_STATUSES) {
    assert.equal(classifyStatusTransition(status, status), STATUS_TRANSITION.NOOP);
  }
});

test('причина маскирует телефон, e-mail и имя клиента', () => {
  const reason = sanitizeHistoryReason(
    'Анна просила перезвонить: +7 (908) 540-38-88, anna@example.com',
    { source: 'admin_ui', clientName: 'Анна' },
  );

  assert.equal(reason, '[имя] просила перезвонить: [телефон], [email]');
  assert.ok(!reason.includes('908'), 'телефон не остаётся в причине');
  assert.ok(!reason.includes('@'), 'e-mail не остаётся в причине');
  assert.ok(!reason.includes('Анна'), 'имя не остаётся в причине');
});

test('маскируются полное имя, отдельные имя и фамилия, но не часть слова', () => {
  assert.equal(
    sanitizeHistoryReason('Анна Иванова просила перезвонить', {
      source: 'admin_ui',
      clientName: 'Анна Иванова',
    }),
    '[имя] просила перезвонить',
  );
  assert.equal(
    sanitizeHistoryReason('Иванова отказалась, Анна подумает', {
      source: 'admin_ui',
      clientName: 'Анна Иванова',
    }),
    '[имя] отказалась, [имя] подумает',
  );
  assert.equal(
    sanitizeHistoryReason('Аннабель — не клиент', {
      source: 'admin_ui',
      clientName: 'Анна',
    }),
    'Аннабель — не клиент',
    'имя не должно резаться внутри другого слова',
  );
});

test('маскируются разные форматы телефона и e-mail без имени', () => {
  const cases = [
    '89085403888',
    '+7 908 540-38-88',
    '+7 908 540–38–88',
    'тел. 8(908)5403888',
    'anna.ivanova+booking@example.ru',
  ];

  for (const value of cases) {
    const reason = sanitizeHistoryReason(`Отказ: ${value}`, { source: 'admin_ui' });
    assert.ok(!/\d{10,}/.test(reason.replace(/\D/g, '')), `телефон не маскирован: ${reason}`);
    assert.ok(!reason.includes('@'), `e-mail не маскирован: ${reason}`);
  }
});

test('системные коды проходят без изменений, пустая причина — null', () => {
  assert.equal(
    sanitizeHistoryReason('slot_conflict', { source: 'system' }),
    'slot_conflict',
  );
  assert.equal(
    sanitizeHistoryReason('slot_conflict', { source: 'ai' }),
    'slot_conflict',
  );
  assert.equal(sanitizeHistoryReason(null, { source: 'admin_ui' }), null);
  assert.equal(sanitizeHistoryReason('   ', { source: 'admin_ui' }), null);
  assert.equal(sanitizeHistoryReason(undefined, { source: 'system' }), null);
});

test('нестроковая причина — ошибка программиста', () => {
  assert.throws(
    () => sanitizeHistoryReason(42, { source: 'admin_ui' }),
    TypeError,
  );
});
