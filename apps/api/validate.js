// HTTP-адаптер контракта заявки. Правила и нормализация живут в
// packages/core/src/domain/request-contract.js; здесь — только старый формат
// ответа/исключения `/api/feedback`: те же тексты, `field` и `status=422`.
// Возвращается нормализованное значение контракта: его сохраняет createRequest.
import {
  CURRENT_CONSENT_VERSION,
  REQUEST_ERROR,
  RequestContractError,
  isEmail,
  normalizePhone,
  normalizeRequest,
  readField as readContractField,
} from '../../packages/core/src/domain/request-contract.js';

export class ValidationError extends Error {
  constructor(message, field) {
    super(message);
    this.name = 'ValidationError';
    this.field = field;
    this.status = 422;
  }
}

export { isEmail, normalizePhone };

// Старый публичный helper остаётся совместимым: бросает ValidationError,
// а не внутреннюю ошибку контракта.
export function readField(...args) {
  try {
    return readContractField(...args);
  } catch (error) {
    if (error instanceof RequestContractError) {
      throw new ValidationError(error.message, error.field);
    }
    throw error;
  }
}

// Публичная форма не выбирает услугу/ресурс по ID: связь появится вместе с
// сидом и маппингом в R2 (US-01/T-04, US-03). Служебные ключи старой формы
// игнорируются, чтобы клиент не мог подставить чужой service_id.
const INTERNAL_ONLY_FIELDS = [
  'serviceId', 'service_id', 'serviceSlug', 'service',
  'resourceId', 'resource_id', 'resourceSlug', 'resource',
];

function withoutInternalFields(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const copy = { ...data };
  for (const field of INTERNAL_ONLY_FIELDS) delete copy[field];
  return copy;
}

export function validatePayload(
  data,
  { now = new Date(), consentVersion = CURRENT_CONSENT_VERSION } = {},
) {
  const result = normalizeRequest(withoutInternalFields(data), {
    now,
    consentVersion,
    source: 'site',
  });
  if (result.ok) return result.value;
  if (result.code === REQUEST_ERROR.HONEYPOT) return { honeypot: true };
  throw new ValidationError(result.message, result.field);
}
