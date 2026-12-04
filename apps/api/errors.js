// Единый конверт ошибок нового API (DECOMPOSITION §3, TD-002).
//
// Старый POST /api/feedback после cutover (US-02/T-05) сохраняет
// { success, message, field } и этот модуль не использует. Новые публичные и
// админские маршруты отвечают { error: { code, message, field? } } и не
// раскрывают SQL, значения полей и ПДн.
import { DatabaseError } from '../../packages/core/src/db/errors.js';
import { RequestContractError } from '../../packages/core/src/domain/request-contract.js';
import { RequestServiceError } from '../../packages/core/src/services/requests.js';

export const API_ERROR_MESSAGES = Object.freeze({
  serviceUnavailable: 'Сервис временно недоступен. Попробуйте позже.',
  internal: 'Внутренняя ошибка. Попробуйте позже.',
});

function envelope(code, message, field) {
  const error = { code, message };
  if (field) error.field = field;
  return { error };
}

// Возвращает { status, body } для sendJson. Ошибки БД любого вида — 503:
// заявка не сохранилась, повтор безопасен; детали остаются в cause/логах.
export function toApiError(error) {
  if (error instanceof RequestServiceError) {
    return {
      status: error.status,
      body: envelope(error.code, error.message, error.field),
    };
  }
  if (error instanceof RequestContractError) {
    return {
      status: 422,
      body: envelope(error.code, error.message, error.field),
    };
  }
  if (error instanceof DatabaseError) {
    return {
      status: 503,
      body: envelope('service_unavailable', API_ERROR_MESSAGES.serviceUnavailable),
    };
  }
  return {
    status: 500,
    body: envelope('internal', API_ERROR_MESSAGES.internal),
  };
}
