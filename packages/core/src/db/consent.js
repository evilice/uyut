// Чтение реестра версий согласия (US-24/T-01).
//
// Активна последняя утверждённая редакция: отдельного флага в таблице нет,
// поэтому новая версия добавляется INSERT'ом и не требует переписывать
// предыдущие строки. Порядок совпадает с consent_versions_approved_idx.
import { normalizeDatabaseError } from './errors.js';

export async function loadActiveConsentVersion(executor) {
  let rows;
  try {
    ({ rows } = await executor.query(
      `SELECT version
         FROM consent_versions
        ORDER BY approved_at DESC, version DESC
        LIMIT 1`,
    ));
  } catch (error) {
    throw normalizeDatabaseError(error);
  }
  return rows[0]?.version ?? null;
}
