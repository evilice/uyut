// Правила жизненного цикла заявки (US-02/T-04).
//
// Чистый домен: матрица переходов и подготовка причины для append-only
// истории. Ни SQL, ни HTTP. Сервис transitionRequest берёт решение отсюда,
// а транзакцию и запись истории держит сам.
//
// Причина в истории неизменяема, поэтому контакты клиента маскируются до
// вставки (TD-009). Системные и автоматические источники передают коды —
// они не содержат ПДн и маскирование их не меняет.

export const REQUEST_STATUSES = Object.freeze([
  'new',
  'conflict',
  'pending',
  'confirmed',
  'declined',
  'cancelled',
  'completed',
  'no_show',
]);

// Финальные статусы дальше не меняются: заявка закрыта для клиента и админки.
export const FINAL_REQUEST_STATUSES = Object.freeze([
  'declined',
  'cancelled',
  'completed',
  'no_show',
]);

export const REQUEST_STATUS_TRANSITIONS = Object.freeze({
  new: Object.freeze(['pending', 'conflict', 'declined']),
  pending: Object.freeze(['confirmed', 'declined', 'cancelled', 'conflict']),
  conflict: Object.freeze(['pending', 'declined', 'cancelled']),
  confirmed: Object.freeze(['completed', 'no_show', 'cancelled']),
  declined: Object.freeze([]),
  cancelled: Object.freeze([]),
  completed: Object.freeze([]),
  no_show: Object.freeze([]),
});

// Значения этой классификации — единственный контракт для сервиса.
export const STATUS_TRANSITION = Object.freeze({
  ALLOWED: 'allowed',
  NOOP: 'noop',
  INVALID: 'invalid',
});

// Источники истории из request_status_history_source_valid.
export const STATUS_HISTORY_SOURCES = Object.freeze([
  'site',
  'admin',
  'admin_ui',
  'max_callback',
  'max_text',
  'system',
  'ai',
]);

// Повтор в тот же статус — не переход: историю и версию он не меняет.
export function classifyStatusTransition(from, to) {
  if (!REQUEST_STATUSES.includes(from) || !REQUEST_STATUSES.includes(to)) {
    return STATUS_TRANSITION.INVALID;
  }
  if (from === to) return STATUS_TRANSITION.NOOP;
  return REQUEST_STATUS_TRANSITIONS[from].includes(to)
    ? STATUS_TRANSITION.ALLOWED
    : STATUS_TRANSITION.INVALID;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// E-mail целиком: маска не должна оставлять домен или локальную часть.
const EMAIL_RE =
  /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+/g;

// Кандидат в телефон — цифры с телефонными разделителями. После совпадения
// проверяем количество цифр: даты и суммы короче 10 цифр не маскируются.
const PHONE_CANDIDATE_RE = /\+?\d[\d\s().\-\u2010-\u2015\u2212]{7,}\d/g;

function maskPhones(text) {
  return text.replace(PHONE_CANDIDATE_RE, (candidate) => {
    const digits = candidate.replace(/\D/g, '');
    return digits.length >= 10 ? '[телефон]' : candidate;
  });
}

function maskClientName(text, clientName) {
  if (typeof clientName !== 'string') return text;
  const full = clientName.trim();
  if (full.length < 2) return text;

  // Маскируем и полное имя, и его части: в причине часто пишут только имя или
  // только фамилию. Длинные кандидаты идут первыми, чтобы полное совпадение
  // не превращалось в два «[имя]». Границы слова не дают заменить имя внутри
  // другого слова (например, «Анна» в «Аннабель»).
  const candidates = [...new Set([
    full,
    ...full.split(/\s+/),
    ...full.split(/[\s-]+/),
  ])]
    .filter((candidate) => candidate.length >= 2)
    .sort((a, b) => b.length - a.length);

  let result = text;
  for (const candidate of candidates) {
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}])${escapeRegExp(candidate)}(?![\\p{L}\\p{N}])`,
      'giu',
    );
    result = result.replace(pattern, '[имя]');
  }
  return result;
}

// Причина для request_status_history. null/пустая строка остаются null:
// CHECK в БД запрещает пустую причину. Для любого источника контакты и имя
// клиента вырезаются до вставки; коды system/ai не содержат ПДн и проходят
// без изменений.
export function sanitizeHistoryReason(reason, { source, clientName } = {}) {
  if (reason === null || reason === undefined) return null;
  if (typeof reason !== 'string') {
    throw new TypeError('sanitizeHistoryReason: reason должен быть строкой или null.');
  }
  const trimmed = reason.trim();
  if (trimmed === '') return null;

  const masked = maskClientName(maskPhones(trimmed.replace(EMAIL_RE, '[email]')), clientName);
  // Маска не должна сама стать причиной: строка из одного разделителя
  // нарушила бы reason_not_blank.
  return masked.trim() === '' ? null : masked;
}
