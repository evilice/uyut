// Валидация payload по контракту §0.2 (каркас B1; реализация — B4).
// Тексты ошибок 422 фиксированы контрактом §0.3.

export class ValidationError extends Error {
  constructor(message, field) {
    super(message);
    this.name = 'ValidationError';
    this.field = field;
  }
}

// TODO(B4): чтение поля с лимитом длины, маска/цифры телефона, e-mail,
// обязательность и диапазоны по режимам, взаимоисключение phone/email.
export function readField() {
  throw new Error('validate.js будет реализован в B4.');
}

export function normalizePhone() {
  throw new Error('validate.js будет реализован в B4.');
}

export function isEmail() {
  throw new Error('validate.js будет реализован в B4.');
}

export function validatePayload() {
  throw new Error('validate.js будет реализован в B4.');
}