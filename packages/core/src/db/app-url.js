// Проверка строки подключения приложения (TD-006): в production API/worker
// обязаны ходить ролью uyut_app, а не владельцем схемы. Вынесено отдельно,
// чтобы API и worker не расходились в разборе user/query-параметров.
export const APP_ROLE = 'uyut_app';

export function assertAppRoleDatabaseUrl(value, name = 'APP_DATABASE_URL') {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name}: некорректный URL подключения.`);
  }
  let urlUser;
  try {
    urlUser = decodeURIComponent(parsed.username);
  } catch {
    throw new Error(`${name}: некорректное кодирование имени пользователя.`);
  }

  // URLSearchParams.getAll возвращает уже раскодированные значения, включая
  // повторы. pg-connection-string берёт последний `user`, поэтому проверяем
  // все: иначе `?user=uyut_app&user=uyut` обошёл бы проверку.
  const queryUsers = parsed.searchParams.getAll('user');
  if (urlUser !== APP_ROLE || queryUsers.some((user) => user !== APP_ROLE)) {
    throw new Error(
      `${name}: в production ожидается роль ${APP_ROLE}, а не владелец схемы.`,
    );
  }
}
