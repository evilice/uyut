// HTTP-адаптер контракта заявки. Правила и нормализация живут в
// packages/core/src/domain/request-contract.js; здесь — только старый формат
// ответа/исключения `/api/feedback`: те же тексты, `field` и `status=422`.
import {
  CONTACT_LABELS,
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

// Нормализованное значение контракта → прежний плоский payload для рендера
// события MAX и старых тестов. Структурированные поля остаются источником
// истины; здесь только представление.
function toLegacyPayload(value) {
  const result = {
    formType: value.formType,
    name: value.clientName,
    contact: CONTACT_LABELS[value.contactType] ?? value.contactType,
    phone: value.contactType === 'email' ? '' : value.contactValue,
    email: value.contactType === 'email' ? value.contactValue : '',
    comment: value.comment ?? '',
    personalDataConsent: 'Да',
  };

  if (value.formType === 'booking') {
    result.workshop = value.fields.workshop;
    result.people = String(value.people);
    result.date = value.fields.date;
  } else if (value.formType === 'event') {
    result.format = value.fields.format;
    result.guests = value.fields.guests;
    result.eventDate = value.fields.eventDate;
    result.place = value.fields.place;
  } else {
    result.sum = value.fields.sum;
  }

  return result;
}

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
  if (result.ok) return toLegacyPayload(result.value);
  if (result.code === REQUEST_ERROR.HONEYPOT) return { honeypot: true };
  throw new ValidationError(result.message, result.field);
}
