// Запись в append-only аудит. Helper принимает клиент уже открытой
// транзакции: изменение и его аудит коммитятся или откатываются вместе.
import { normalizeDatabaseError } from './errors.js';
import { mapAuditEvent } from './mappers.js';

export const AUDIT_SOURCES = new Set([
  'admin_ui',
  'max_callback',
  'max_text',
  'system',
  'ai',
]);

function requireText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`appendAudit: поле ${field} должно быть непустой строкой.`);
  }
  return value;
}

// before/after — только JSON-объекты: свободный текст клиента в аудит не
// попадает (whitelist полей появится в US-05/T-01).
function jsonOrNull(value, field) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object') {
    throw new TypeError(`appendAudit: поле ${field} должно быть объектом или null.`);
  }
  try {
    return JSON.stringify(value);
  } catch (error) {
    throw new TypeError(`appendAudit: поле ${field} не сериализуется в JSON.`, { cause: error });
  }
}

export async function appendAudit(client, event = {}) {
  if (!client || typeof client.query !== 'function') {
    throw new TypeError('appendAudit: нужен клиент транзакции (client из withTransaction).');
  }

  const {
    source,
    action,
    entityType,
    entityId = null,
    before = null,
    after = null,
  } = event;

  if (!AUDIT_SOURCES.has(source)) {
    throw new TypeError(
      `appendAudit: source должен быть одним из: ${[...AUDIT_SOURCES].join(', ')}.`,
    );
  }
  // Системный актор — только для source=system; действие администратора без
  // actor нельзя приписать никому.
  const actor = event.actor ?? (source === 'system' ? 'system' : undefined);
  requireText(actor, 'actor');
  requireText(action, 'action');
  requireText(entityType, 'entityType');
  if (entityId !== null && typeof entityId !== 'string') {
    throw new TypeError('appendAudit: поле entityId должно быть строкой или null.');
  }
  const beforeJson = jsonOrNull(before, 'before');
  const afterJson = jsonOrNull(after, 'after');

  // Пул тоже умеет query, но выполнит INSERT вне транзакции изменения.
  // Клиент, полученный из пула, имеет release; standalone Client и Pool — нет.
  if (typeof client.release !== 'function') {
    throw new TypeError(
      'appendAudit: нужен клиент транзакции из пула, а не пул или standalone Client.',
    );
  }

  try {
    const { rows } = await client.query(
      `INSERT INTO audit_events (actor, source, action, entity_type, entity_id, "before", "after")
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)
       RETURNING id, actor, source, action, entity_type, entity_id, "before", "after", created_at`,
      [
        actor,
        source,
        action,
        entityType,
        entityId,
        beforeJson,
        afterJson,
      ],
    );
    return mapAuditEvent(rows[0]);
  } catch (error) {
    throw normalizeDatabaseError(error);
  }
}
