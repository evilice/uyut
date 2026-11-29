# План доработки форм обратной связи

Документ — рабочий план для ИИ-агента. Пункты `F*` — фронтенд, `B*` — бэкенд.
Каждый пункт самодостаточен: файлы, действия, проверки, критерии готовности.

Исходное состояние:

- `index.html:221–222` — один `<dialog id="modal">` с тремя группами полей.
- `assets/js/main.js:13–61` — открытие режимов, `setModeRequired`, отправка.
- `server/legacy/send.php` / `server/legacy/mail-settings.php` — legacy PHP-приёмник
  (перенесён в `server/legacy/`, с веба закрыт `server/.htaccess`). **В этом
  плане он заменяется Node.js-сервисом**; PHP остаётся только до cutover.
- `assets/css/styles.css:162–196` — стили диалога и формы.
- `tools/tests/test-form.mjs` — проверки веток ответа (только booking).

Целевая архитектура: Node.js 20+ обслуживает статику и `POST /api/feedback`
(один процесс, reverse proxy для TLS). Каждая заявка превращается в событие
`feedback.created` и отправляется через MAX Bot API в канал руководителя.
PHP-файлы удаляются после проверки Node-версии; SMTP/почтовый шлюз не
используется — события идут через MAX Bot API.

## Статус и регламент сессий

- **Статус:** план готов, код ещё не менялся. Источник истины по объёму работ —
  этот документ; `docs/README.md` — краткая карта проекта.
- **Одна сессия = один пункт** `F*` или `B*`. Не смешивать несколько задач в
  одной сессии, кроме явно связанных (например, F1+F7).
- Перед началом сессии прочитать §0 (контракт), свой пункт и его зависимости
  из §3. Не менять контракт §0.2/0.3 без отдельного решения.
- В конце сессии: прогнать указанные проверки, записать что изменено, что не
  проверено и какой пункт следующий.
- Порядок работ — §3; Definition of Done — §4.
- Юридические тексты F11 согласует владелец; без этого production-cutover
  запрещён.
- Статус задачи отмечать здесь же: `не начато` → `в работе` → `готово`
  (с датой/коммитом). Не начинать зависимую задачу, пока предыдущая не
  `готово`, если §3 не разрешает параллельность.

| ID | Задача | Статус |
|---|---|---|
| F1 | Разметка формы | не начато |
| F2 | Режимы без `setModeRequired` | не начато |
| F3 | Отправка, timeout, `aria-busy` | не начато |
| F4 | Ошибки и фокус | не начато |
| F5 | Валидация и UX | не начато |
| F6 | Доступность | не начато |
| F7 | CSS формы | не начато |
| F8 | Кэш и документация | не начато |
| F9 | Тесты фронтенда | не начато |
| F10 | Скриншоты формы | не начато |
| F11 | Юридические страницы | не начато |
| B1 | Каркас Node-проекта | не начато |
| B2 | Конфиг MAX и CA | не начато |
| B3 | HTTP, статика, безопасность | не начато |
| B4 | Валидация payload | не начато |
| B5 | Текст события MAX | не начато |
| B6 | Клиент MAX Bot API | не начато |
| B7 | Rate limit по IP | не начато |
| B8 | Тесты бэкенда | не начато |
| B9 | Деплой, staging, cutover | не начато |

---

## 0. Общие решения и контракт

### 0.1. Границы работ

Входит:

- разметка модальной формы и её CSS;
- JS открытия режимов, отправки, ошибок, сброса;
- Node.js-бэкенд: статика + `POST /api/feedback`, валидация, событие в MAX;
- интеграция с MAX Bot API: токен бота, канал руководителя, очередь 2 msg/s;
- обновление `privacy.html`/`consent.html` под передачу заявки через MAX;
- миграция с PHP на Node, тесты, документация и деплой.

Не входит:

- каталог и изображения;
- новый режим «просто вопрос»/«отзыв»;
- CAPTCHA, аналитика, хранение заявок в БД;
- настройка DNS/TLS/reverse proxy вне репозитория;
- переписывание юридических текстов «с нуля» — только актуализация каналов
  передачи данных, финальный текст подтверждает владелец.

### 0.2. Единый контракт полей

Транспорт: `POST /api/feedback`, `Content-Type: application/json`.
Ответ всегда JSON. `GET /api/health` — служебный health-check.
Событие: `feedback.created`; после успешной валидации сервер отправляет его
в канал MAX. Клиент не обращается к MAX напрямую.

Общие поля для всех трёх режимов:

| Поле | Тип | Обяз. | Ограничение | Примечание |
|---|---|---:|---|---|
| `formType` | hidden | да | `booking` / `event` / `certificate` | задаёт режим |
| `_honey` | text | нет | — | honeypot, должен быть пустым |
| `name` | text | да | 80 символов | `autocomplete="name"` |
| `phone` | tel | да | 25 символов, 10–15 цифр | `autocomplete="tel"` |
| `email` | email | нет | 254 символа | валидный адрес, если заполнен |
| `contact` | select | нет | `Телефон` / `Telegram` | по умолчанию `Телефон` |
| `comment` | textarea | нет | 1500 символов | общий для всех режимов |
| `personalDataConsent` | checkbox | да | значение `Да` | сервер проверяет точное значение |

Поля режимов:

| Режим | Поле | Тип | Обяз. | Ограничение |
|---|---|---|---:|---|
| `booking` | `workshop` | hidden | нет | 120 символов; пусто = «нужна помощь с выбором» |
| `booking` | `people` | number | нет | целое 1–50 |
| `booking` | `date` | datetime-local | нет | формат `Y-m-d\TH:i`, не в прошлом |
| `event` | `format` | select | да | ровно одно из: `Детский день рождения`, `День рождения для взрослых`, `Девичник / встреча`, `Корпоратив`, `Выездной мастер-класс` |
| `event` | `guests` | number | нет | целое 2–100 |
| `event` | `eventDate` | date | нет | формат `Y-m-d`, не раньше сегодня |
| `event` | `place` | text | нет | 200 символов |
| `certificate` | `sum` | number | нет | целое 500–100000, `(sum - 500) % 100 === 0` |

Правила:

1. Поля неактивного режима **не отправляются**. В разметке это `fieldset[disabled]`,
   а не только `display:none`.
2. Имена `eventName`, `eventPhone`, `eventEmail`, `certName`, `certPhone`,
   `certEmail`, `eventComment` удаляются. Остаются только имена из таблицы.
3. `workshop` — это название выбранного мастер-класса. Для кнопки без выбранного
   занятия поле пустое, а в событии бэкенд пишет «не выбран — нужна помощь».
4. Клиент не отправляет ключи `Тип заявки` и `Согласие на обработку персональных
   данных`: сервер их не читает.
5. Сервер не доверяет клиенту: обязательность, диапазоны, белые списки и длины
   проверяются повторно.

Пример payload для `booking`:

```json
{
  "formType": "booking",
  "_honey": "",
  "name": "Анна",
  "phone": "+7 (908) 540-38-88",
  "email": "anna@example.org",
  "contact": "Телефон",
  "workshop": "Гончарный круг",
  "people": "2",
  "date": "2026-12-05T12:00",
  "comment": "Хотим впервые",
  "personalDataConsent": "Да"
}
```

Для `event` и `certificate` набор ключей тот же минус чужие поля режима.

### 0.3. Контракт ответа

Успех и ошибки — JSON:

```json
{ "success": true, "message": "Заявка передана оператору." }
{ "success": false, "message": "Укажите корректный номер телефона.", "field": "phone" }
```

- `field` — необязательный ключ только для ошибок валидации `422`.
- `field` содержит имя поля из контракта (`name`, `phone`, `format`, `sum` и т.д.).
- Ключа `stored` нет и не будет; интерфейс не обещает сохранение заявки.
- HTTP-коды: `200`, `400`, `403`, `404`, `405`, `413`, `415`, `422`, `429`,
  `500`, `503`; `429` — rate limit B7 (включён по умолчанию).
- `500` — непредвиденное исключение; ответ всегда JSON, без трейса и путей.
- Фиксированные тексты:
  - `400` — «Некорректные данные формы.»;
  - `403` — «Недопустимый источник заявки.»;
  - `404` — «Не найдено.» (для `/api/*`);
  - `405` — «Используйте форму на сайте.»;
  - `413` — «Слишком большой запрос.»;
  - `415` — «Формат запроса не поддерживается.»;
  - `503` не настроено — «Отправка заявок пока не настроена. Пожалуйста,
    позвоните в мастерскую.»;
  - `503` доставка — «Не удалось отправить заявку. Позвоните в мастерскую или
    повторите попытку позже.»;
  - `500` — «Внутренняя ошибка. Позвоните в мастерскую.»;
  - `429` — «Слишком много заявок. Попробуйте позже или позвоните в
    мастерскую.».
- `422` — точные тексты (одно и то же в `ValidationError`, тестах и UI):
  - `formType` — «Выберите тип заявки.»;
  - `personalDataConsent` — «Необходимо согласие на обработку персональных
    данных.»;
  - `name` пусто — «Укажите имя.»; длиннее 80 — «Поле «Имя» слишком длинное.»;
  - `phone` пусто — «Укажите телефон.»; формат/цифры — «Укажите корректный
    номер телефона.»; длиннее 25 — «Поле «Телефон» слишком длинное.»;
  - `email` — «Укажите корректный адрес электронной почты.»; длиннее 254 —
    «Поле «E-mail» слишком длинное.»;
  - `format` — «Выберите формат мероприятия.»;
  - `contact` — «Выберите способ связи.»;
  - `people` — «Укажите количество участников от 1 до 50.»;
  - `guests` — «Укажите количество гостей от 2 до 100.»;
  - `sum` — «Укажите сумму сертификата от 500 до 100 000 ₽ (шаг 100 ₽).»;
  - `date` — «Укажите корректную дату и время.»; прошлое — «Дата и время не
    могут быть в прошлом.»;
  - `eventDate` — «Укажите корректную дату.»; прошлое — «Дата не может быть в
    прошлом.»;
  - `workshop` — «Поле «Мастер-класс» слишком длинное.»;
  - `place` — «Поле «Место проведения» слишком длинное.»;
  - `comment` — «Поле «Комментарий» слишком длинное.».
- Клиент показывает `message` как текст (`textContent`), не HTML.

### 0.4. Совместимость

- Node.js **20 LTS или новее** для сервера (проверять на 20 и 22).
- Browser/CDP-тесты (`tools/tests/*.mjs`) требуют **Node 22+**: `cdp.mjs`
  использует глобальный `WebSocket`, которого нет в Node 20. Это не требование
  к серверу, только к тестовому окружению; зафиксировать в docs/DoD.
- ESM (`"type": "module"`), без сборки фронтенда.
- Зависимости: только `sirv` (статика); MAX Bot API — через встроенный `fetch`
  Node 20. Тесты — встроенный `node:test`.
- JS фронтенда — классический скрипт; `openForm` остаётся глобальной функцией
  (её проверяет `cdp.mjs` при ожидании готовности страницы).
- PHP в целевой архитектуре нет; `send.php`/`mail-settings.php` — только
  временный legacy до cutover.
- Внешний вид и тексты, не описанные в плане, не менять.

---

# 1. Фронтенд

## F1. Разметка: общие поля + `fieldset` по режимам

**Файл:** `index.html`, блок `<dialog class="modal" id="modal" ...>` (строки 221–222).

**Цель:** убрать три копии контактов и сделать так, чтобы неактивные поля не
попадали в `FormData`.

**Действия:**

1. Заменить только блок `<dialog id="modal">…</dialog>`. Не трогать
   `detailModal`, `guestLightbox`, остальную страницу.
2. У формы поставить `action="/api/feedback"` (вместо `send.php`). Метод
   остаётся `POST`, id `modalForm`.
3. В `<dialog>` добавить `aria-describedby="modalDesc"` (сейчас есть только
   `aria-labelledby="modalTitle"`).
4. Сохранить иерархию, на которую опирается CSS:
   `<form id="modalForm"><div class="form-fields">…</div><div class="form-actions">…</div></form>`.
   Внутри `.form-fields` оставить:
   - `input#formType[name=formType][type=hidden]`;
   - `input[name=_honey].honeypot` с `aria-hidden="true"`, `tabindex="-1"`,
     `autocomplete="off"`;
   - общие поля `name`, `phone`, `email`, `contact`;
   - `fieldset#bookingFields` (активен по умолчанию);
   - `fieldset#eventFields[disabled][hidden]`;
   - `fieldset#certFields[disabled][hidden]`;
   - общий `textarea[name=comment]`.

   `.form-actions` (согласие, `formError`, кнопка, `formNote`) — **сосед**
   `.form-fields` внутри `<form>`, не его ребёнок. Не вкладывать его в
   прокручиваемый `.form-fields`.
5. В `bookingFields`:
   - статичная строка вместо `readonly`-инпута:
     `<p class="form-summary">Мастер-класс: <strong id="workshopTitle"></strong></p>`;
   - `<input id="workshopInput" name="workshop" type="hidden">`;
   - `people` и `date` в `.two-fields`.
6. В `eventFields`:
   - `format` — `select` с обязательным пустым первым пунктом:
     `<option value="" disabled selected>Выберите формат</option>`;
   - затем ровно пять пунктов с такими `value` и текстом:
     `Детский день рождения`, `День рождения для взрослых`,
     `Девичник / встреча`, `Корпоратив`, `Выездной мастер-класс`;
   - `guests` и `eventDate` в `.two-fields`;
   - `place`.
7. В `certFields` — только `sum`.
8. Полная разметка полей (подписи — точный текст `<label>`):

| Поле | id | Подпись | Атрибуты |
|---|---|---|---|
| `name` | — | `Имя` | `required`, `autocomplete="name"`, `maxlength="80"`, `placeholder="Как к вам обращаться?"` |
| `phone` | — | `Телефон` | `required`, `type="tel"`, `inputmode="tel"`, `autocomplete="tel"`, `maxlength="25"`, `pattern="[0-9+()\s-]{10,25}"`, `title="Например: +7 908 540-38-88"`, `placeholder="+7 ___ ___-__-__"` |
| `email` | — | `E-mail` | `type="email"`, `autocomplete="email"`, `maxlength="254"`, `inputmode="email"`, `autocapitalize="off"`, `spellcheck="false"`, `placeholder="name@example.com"` |
| `contact` | — | `Способ связи` | select; `<option>Телефон</option><option>Telegram</option>`; без пустого пункта |
| `workshop` | `workshopInput` | — | `type="hidden"` |
| `people` | — | `Участников` | `type="number"`, `inputmode="numeric"`, `min="1"`, `max="50"`; **без `value`** |
| `date` | — | `Желаемая дата и время` | `type="datetime-local"`; **без `value`** |
| `format` | — | `Формат мероприятия` | select, `required`; пустой пункт `value="" disabled selected`; пять значений выше |
| `guests` | — | `Гостей` | `type="number"`, `inputmode="numeric"`, `min="2"`, `max="100"`; **без `value`** |
| `eventDate` | — | `Желаемая дата` | `type="date"`; **без `value`** |
| `place` | — | `Место проведения` | `maxlength="200"`, `placeholder="В мастерской / ваш адрес"` |
| `sum` | — | `Сумма сертификата` | `type="number"`, `inputmode="numeric"`, `min="500"`, `max="100000"`, `step="100"`, `placeholder="Например, 2000"` |
| `comment` | — | `Комментарий` | `maxlength="1500"`, `rows="3"`, `placeholder="Расскажите о пожеланиях"` |

Статичная строка мастер-класса: `<p class="form-summary">Мастер-класс: <strong id="workshopTitle"></strong></p>`.

Согласие и примечание — сохранить существующий текст и ссылки:

```html
<label class="privacy-consent">
  <input name="personalDataConsent" type="checkbox" value="Да" required>
  <span><span aria-hidden="true" class="req">*</span> Даю отдельное согласие на
  обработку персональных данных для ответа на заявку. С
  <a href="consent.html" rel="noopener" target="_blank">текстом согласия<span
    class="visually-hidden"> (откроется в новой вкладке)</span></a> и
  <a href="privacy.html" rel="noopener" target="_blank">политикой обработки
  персональных данных<span class="visually-hidden"> (откроется в новой
  вкладке)</span></a> ознакомлен(а).</span>
</label>
<small class="form-note" id="formNote"><span class="req" aria-hidden="true">*</span>
  Обязательные поля. Данные будут отправлены оператору для обработки заявки;
  рекламные рассылки не выполняются.</small>
```

9. Ошибка формы — постоянный элемент, а не создаваемый в JS:
   `<p class="send-error" id="formError" role="alert" tabindex="-1" hidden></p>`
   перед кнопкой отправки.
10. Кнопка: `<button class="button button-gold full" id="submitRequest" type="submit">Отправить заявку</button>`.
11. В ссылках на `consent.html` и `privacy.html` использовать HTML согласия из
    F1.8 как есть: там уже есть по одному
    `<span class="visually-hidden"> (откроется в новой вкладке)</span>`.
    Не добавлять второй span.
12. Сохранить `id="success"`, `role="status"`, `tabindex="-1"`, структуру
    `span` + `h3` + `p` + кнопка `data-close`: на неё опираются тесты.
13. Не добавлять inline-стили и inline-скрипты.

**Проверка:**

- `grep -nE "eventName|eventPhone|eventEmail|certName|certPhone|certEmail|eventComment|workshopField" index.html` не даёт совпадений.
- В форме нет двух контролов с одинаковым `name`.
- `#eventFields` и `#certFields` имеют `disabled` и `hidden` в исходном HTML.
- `#bookingFields` не имеет `disabled`/`hidden`.
- `#modalForm.getAttribute('action') === '/api/feedback'`.

**Готово, если:** разметка соответствует таблицам 0.2 и F1, тестовые селекторы
`[name=name]`, `[name=phone]`, `[name=email]`, `[name=people]`, `[name=date]`,
`[name=personalDataConsent]` продолжают существовать.

## F2. JS: режимы без `setModeRequired`

**Файл:** `assets/js/main.js`, блок строк 13–43.

**Цель:** один источник правды для режимов; неактивные `fieldset` выключены
нативно.

**Действия:**

1. Сохранить глобальную функцию `function openForm(type, workshop = '')`.
   Не заменять её на `const`/стрелочную: `cdp.mjs` проверяет
   `typeof openForm === 'function'`.
2. Добавить рядом конфиг:

```js
const FORM_MODES = {
  booking: {
    kicker: 'Запись',
    title: 'Записаться',
    desc: 'Оставьте контакты — поможем выбрать занятие и согласуем детали.',
  },
  event: {
    kicker: 'Мероприятие',
    title: 'Обсудить мероприятие',
    desc: 'Расскажите, какой повод планируете, сколько будет гостей и где хотите провести мероприятие. Мы предложим подходящие мастер-классы и согласуем детали.',
  },
  certificate: {
    kicker: 'Подарочный сертификат',
    title: 'Купить сертификат',
    desc: 'Мы свяжемся с вами, чтобы оформить сертификат и согласовать способ оплаты.',
  },
};
const MODE_FIELDSETS = {
  booking: document.getElementById('bookingFields'),
  event: document.getElementById('eventFields'),
  certificate: document.getElementById('certFields'),
};
const formError = document.getElementById('formError');
const phoneText = document.querySelector('.contact-phone')?.textContent.trim() || '+7 (908) 540-38-88';
```

3. Удалить `bookingRequired`, `eventRequired`, `certRequired`, `setModeRequired`
   и обёртку `openForm = function...`.
4. В `openForm`:
   - если `type` нет в `FORM_MODES`, использовать `booking`;
   - `document.body.classList.add('lock')`, `modal.showModal()`, `focusDialog(modal)` — как сейчас;
   - `formType.value = mode`;
   - для `booking`: `workshopInput.value = workshop || ''`,
     `workshopTitle.textContent = workshop || 'Помогите выбрать мастер-класс'`;
   - для остальных: **не трогать** `workshopInput`/`workshopTitle` — поле лежит
     в выключенном `fieldset` и не отправится; при возврате в booking значение
     сохранится;
   - пройти по `MODE_FIELDSETS`: активному `disabled = false; hidden = false`,
     остальным `disabled = true; hidden = true`;
   - выставить `modalKicker/title/desc` из `FORM_MODES`;
   - `form.classList.remove('hidden')`, `success.classList.add('hidden')`;
   - скрыть и очистить `formError`, снять `aria-invalid` со всех полей формы и
     удалить у них `aria-describedby="formError"`, если он был добавлен;
   - вернуть кнопку: `disabled = false`, `textContent = 'Отправить заявку'`;
   - снять `aria-busy`; сбросить `phone.setCustomValidity('')`;
   - вызвать `updateDateMins()`; функция объявляется здесь же (F5 только
     использует её):

```js
function updateDateMins() {
  // Та же таймзона, что и на сервере: иначе клиентский min разъедется с 422.
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Saratov', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const get = type => parts.find(p => p.type === type)?.value || '00';
  const ymd = `${get('year')}-${get('month')}-${get('day')}`;
  const hm = `${get('hour')}:${get('minute')}`;
  document.querySelector('[name="date"]').min = `${ymd}T${hm}`;
  document.querySelector('[name="eventDate"]').min = ymd;
}
```

5. Не сбрасывать значения common-полей и полей режимов при обычном открытии:
   черновик при случайном закрытии сохраняется. Значения неактивных `fieldset`
   не отправляются, поэтому это безопасно. Исключение — `workshop`: при
   открытии `booking` без названия он очищается, чтобы не показывать чужой
   мастер-класс. Сброс всей формы делается только после успешной отправки (F3).

**Проверка:**

- После открытия `booking`: `#eventFields.disabled === true`, `#certFields.disabled === true`,
  `#bookingFields.disabled === false`.
- После `openForm('event')`: наоборот.
- `grep -n "setModeRequired" assets/js/main.js` пусто.
- `typeof openForm` в консоли — `function`.

**Готово, если:** переключение режимов не требует ручного управления `required`,
а неактивные поля не попадают в `FormData`.

## F3. Отправка: чистый payload, таймаут, `aria-busy`

**Файл:** `assets/js/main.js`, обработчик `form.addEventListener('submit', ...)`.

**Действия:**

1. Убрать верхнеуровневый `form.reportValidity()`: нативная валидация уже
   произошла до события `submit`. Оставить `e.preventDefault()`.
   Отдельный вызов `reportValidity()` останется только в проверке телефона (F5),
   где он нужен для показа `setCustomValidity`.
   **Порядок:** сразу после `preventDefault()` выполнить проверку количества
   цифр телефона из F5.3. Если она не прошла — `return` **до** установки
   `aria-busy`, `submit.disabled` и текста «Отправляем…». Иначе кнопка застрянет.
2. Убрать `data.set('Тип заявки', ...)` и
   `data.set('Согласие на обработку персональных данных', ...)`.
3. Payload:
   `const payload = Object.fromEntries(new FormData(form).entries());`
   Никаких дополнительных ключей.
4. Перед запросом:
   - `formError.hidden = true; formError.textContent = '';`
   - `form.setAttribute('aria-busy', 'true');`
   - `submit.disabled = true; submit.textContent = 'Отправляем…';`
5. `AbortController` с таймаутом 25 000 мс. Это должно быть **больше** общего
   бюджета MAX на сервере: `MAX_QUEUE_WAIT_MS` 10 с + `MAX_REQUEST_TIMEOUT_MS`
   10 с = 20 с (B6). Иначе браузер отменит запрос, а событие всё равно уйдёт.
   `result` объявить **до** `try`, иначе `catch` не увидит
   `result.message`/`result.field`:

```js
let result = {};
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), 25000);
try {
  const response = await fetch(form.action, {
    method: 'POST',
    body: JSON.stringify(payload),
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    signal: controller.signal,
  });
  // ...
} finally {
  clearTimeout(timer);
  form.removeAttribute('aria-busy');
}
```

6. Разбор ответа:
   - `try { result = await response.json(); } catch (_) {}` (переменная уже
     объявлена до `try`);
   - успех только если `response.ok && result.success === true`;
   - `result.stored` игнорировать, не менять текст на «сохранено».
7. Успех:
   - `form.reset()` — до скрытия формы; это очищает поля, чекбокс согласия и
     `formType`;
   - `submit.disabled = false` — чтобы F9-проверка «после ответа кнопка
     активна» проходила; форма всё равно скрывается;
   - `form.classList.add('hidden')`;
   - тексты success оставить текущими: «Заявка отправлена», «Спасибо! Свяжемся
     с вами по указанным контактам.», иконка `✓`;
   - `success.classList.remove('hidden'); success.focus();`.
8. Ошибка — через `showFormError()` из F4 (реализовать F4 до F3 или объявить
   функцию выше обработчика). Различать:
   - `err.name === 'AbortError'` или `controller.signal.aborted` → сообщение о
     таймауте;
   - иначе — `result.message`, если это непустая строка, иначе общее сетевое.
9. В `finally` всегда вернуть `aria-busy`, но **не** включать кнопку: это делает
   success-ветка (кнопка скрыта) или error-ветка (F4).

**Проверка:**

- В перехваченном `fetch` body для booking нет `format`, `guests`, `eventDate`,
  `place`, `sum`, `eventName*`, `certName*`, `Тип заявки`, `Согласие...`.
- Для event нет `workshop`, `people`, `date`, `sum`.
- Для certificate нет `workshop`, `people`, `date`, `format`, `guests`,
  `eventDate`, `place`.
- В body всегда есть `formType`, `_honey`, `name`, `phone`, `email`, `contact`,
  `comment`, `personalDataConsent`.
- При зависшем `fetch` через 25 с показывается ошибка, кнопка снова активна.

**Готово, если:** сервер получает ровно контракт 0.2, а интерфейс не зависает.

## F4. Ошибки: сообщение сервера, фокус, сброс

**Файл:** `assets/js/main.js`.

**Действия:**

1. Добавить функцию:

```js
function showFormError(message, field) {
  formError.textContent = message;
  formError.hidden = false;
  const el = field ? form.elements.namedItem(field) : null;
  const usable = el && typeof el.focus === 'function' && el.type !== 'hidden' &&
    !el.disabled && !el.closest('fieldset[disabled]');
  if (usable) {
    el.setAttribute('aria-invalid', 'true');
    el.setAttribute('aria-describedby', 'formError');
    el.focus();
    el.scrollIntoView({ block: 'center' });
    return;
  }
  // Скрытые/выключенные поля (например, formType) не могут принять фокус.
  formError.focus();
}
```

2. Телефон для текста ошибки брать из уже объявленной в F2 `phoneText`
   (`.contact-phone` или fallback `+7 (908) 540-38-88`). Не объявлять вторую
   переменную и не использовать `${phone}`.
3. Тексты:
   - таймаут: `Сервер не ответил вовремя. Попробуйте ещё раз или позвоните: ${phoneText}.`
   - сеть/неизвестно: `Заявка не отправлена. Проверьте подключение и попробуйте ещё раз. Если ошибка повторится, позвоните: ${phoneText}.`
   - если `result.message` — непустая строка, показывать её как есть
     (через `textContent`, без HTML).
4. В error-ветке:
   - `submit.disabled = false;`
   - `submit.innerHTML = 'Повторить отправку <b aria-hidden="true">↻</b>';`
   - вызвать `showFormError(message, result.field)`.
5. Очищать ошибку:
   - при открытии формы (F2);
   - перед новой отправкой (F3);
   - по событию `input`/`change` на форме — скрывать `formError`, снимать
     `aria-invalid` и удалять `aria-describedby="formError"` с изменившегося
     поля.
6. `aria-invalid` ставить в существующем обработчике `invalid`, снимать на
   `input`/`change`.

**Проверка:**

- `422` с `field: "phone"` → текст сообщения сервера, фокус на `phone`,
  `aria-invalid="true"`.
- `503` с сообщением «Отправка заявок пока не настроена…» → именно этот текст.
- Сетевая ошибка → общий текст с номером телефона.
- После исправления поля и повторной отправки ошибка исчезает.
- `.send-error` имеет `role="alert"` (тест `test-form.mjs` это проверяет).

**Готово, если:** пользователь всегда понимает, что произошло, и куда нажать.

## F5. Валидация и UX полей

**Файл:** `assets/js/main.js`, `index.html`.

**Действия:**

1. `updateDateMins()` уже объявлена в F2; здесь только использовать её результат.
   `date.min` — `YYYY-MM-DDTHH:MM` в `Europe/Saratov`, `eventDate.min` —
   `YYYY-MM-DD` в `Europe/Saratov` (та же таймзона, что на сервере).
2. Нормализация телефона на `blur`:
   - 11 цифр, начинается с `7` или `8` → `+7 (XXX) XXX-XX-XX`;
   - 10 цифр → `+7 (XXX) XXX-XX-XX`;
   - иначе оставить как ввёл пользователь.
   Не форматировать во время ввода, чтобы не мешать редактированию.
3. Проверка количества цифр телефона до отправки:
   - в обработчике `submit` (после `preventDefault`, **до** `aria-busy`,
     `submit.disabled` и `fetch`) посчитать `phone.value.replace(/\D/g, '')`;
   - если цифр `< 10` или `> 15`: `phone.setCustomValidity('Укажите корректный номер телефона.')`,
     `phone.reportValidity()`, `phone.focus()`, `return`. Нативную подсказку
     `reportValidity()` не дублировать через `showFormError`;
   - на `input` телефона снимать `setCustomValidity('')`.
   Это выравнивает клиент с серверным правилом 10–15 цифр: `pattern` проверяет
   только набор символов и длину строки, но не количество цифр.
4. Не добавлять значения по умолчанию для `people`, `guests`, `sum`.
5. `format` — пустой обязательный пункт (F1), чтобы не отправлялся случайный
   «Детский день рождения».
6. `maxlength` на всех текстовых полях (F1); сервер всё равно проверяет длину
   (B2) и возвращает `422`, а не обрезает молча.
7. Не добавлять маску, которая не даёт вставить международный номер.
8. `autocomplete`/`inputmode` — по таблице F1.

**Проверка:**

- `people.value === ''`, `guests.value === ''` при открытии.
- После `openForm('booking')` `date.min` непустой и соответствует сегодняшней
  дате; после `openForm('event')` `eventDate.min` соответствует сегодняшней дате.
- Ввод `8 908 540-38-88` и `blur` → `+7 (908) 540-38-88`.
- 9 и 16 цифр блокируются на клиенте; 10, 11 и 15 проходят.
- Попытка отправить event без `format` блокируется браузером.
- Ввод 1501 символа в комментарий невозможен через UI; прямой POST → `422`.

**Готово, если:** клиентская валидация совпадает с серверной по смыслу, но не
подменяет её.

## F6. Доступность

**Файл:** `index.html`, `assets/js/main.js`, `assets/css/styles.css`.

**Действия:**

1. `<dialog>`: `aria-labelledby="modalTitle" aria-describedby="modalDesc"`.
2. `formError`: `role="alert"`, `tabindex="-1"`, скрыт через `hidden`.
3. `form` получает `aria-busy="true"` на время запроса и теряет его в `finally`.
4. После успеха фокус на `#success` (уже есть); текст success не меняется.
5. `workshop` — статичная строка + hidden input, а не `readonly`-инпут.
6. Только ссылки `consent.html` и `privacy.html` из F1 получают визуально
   скрытое пояснение «(откроется в новой вкладке)». Остальные `target="_blank"`
   на странице не трогать: это вне scope.
7. `aria-invalid` и `aria-describedby="formError"` ставятся/снимаются (F4).
   Не удалять видимый `:focus-visible`.
8. Не добавлять `autofocus` в поля: при открытии диалога фокус идёт на диалог,
   чтобы скринридер объявил заголовок. Это существующее поведение сохранить.
9. Легенды `fieldset` не обязательны: у каждого контрола есть `<label>`.
   Не добавлять пустые `legend`.

**Проверка:**

- В DOM у диалога есть оба `aria-*`.
- При отправке `form[aria-busy="true"]`, после ответа атрибута нет.
- В success фокус на `#success`.
- Ссылки имеют скрытый текст для скринридера.

**Готово, если:** форма проходит ручную проверку клавиатурой (Tab/Shift+Tab,
Escape, Enter) и скринридером (заголовок, ошибка, успех).

## F7. CSS

**Файл:** `assets/css/styles.css`, блок формы (строки 162–196) и мобильный блок
`@media(max-width:700px)` (строка 360).

**Действия:**

1. Сбросить стили `fieldset`:

```css
.form-fields fieldset{border:0;margin:0;padding:0;min-width:0;display:grid;gap:13px}
.form-fields fieldset[hidden]{display:none}
```

Правило `[hidden]` обязательно: авторский `display:grid` иначе перебьёт
браузерное `display:none` у атрибута `hidden`.

2. Стиль статичной строки мастер-класса:

```css
.form-summary{font-size:var(--fs-xs);letter-spacing:.06em;text-transform:uppercase;color:var(--muted);font-weight:700;margin:0}
.form-summary strong{display:block;margin-top:7px;padding:12px 13px;border:1px solid var(--line);background:var(--white);color:var(--ink);font-size:var(--fs-base);font-weight:400;letter-spacing:0;text-transform:none}
```

3. Добавить `.visually-hidden` (если ещё нет):

```css
.visually-hidden{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
```

4. В `@media(max-width:700px)` добавить `.form-fields fieldset{gap:10px}`,
   чтобы внутренние отступы совпали с `.form-fields`.
5. `.send-error` оставить как есть; `[hidden]` скроет его без дополнительных
   правил.
6. Не менять существующие `.two-fields`, `.form-actions`, `.privacy-consent`,
   `.success`.

**Проверка:**

- При `hidden` fieldset не виден (проверить computed `display:none`).
- На 390 px форма не даёт горизонтального скролла, поля не выходят за карточку.
- `.form-summary` выглядит как подпись, а не как инпут.

**Готово, если:** визуально форма не изменилась, кроме нового summary и
расположения полей.

## F8. Кэш и документация

**Файлы:** `index.html`, `docs/README.md`, `tools/tests/README.md`.

**Действия:**

1. Поднять версии в `index.html`:
   - `assets/css/styles.css?v=14` → `v=15`;
   - `assets/js/main.js?v=7` → `v=8`.
2. В `docs/README.md` обновить строку «Сейчас: `styles.css` = 14, `main.js` = 7…».
3. В `docs/README.md` переписать раздел про бэкенд: Node.js 20+,
   `POST /api/feedback`, `npm ci`, `npm start`, `npm test`, переменные
   `MAX_BOT_TOKEN`/`MAX_CHAT_ID`, `NODE_EXTRA_CA_CERTS`, деплой через systemd +
   reverse proxy. Убрать инструкции `php -l`/`test-send.mjs` и всё про SMTP/SPF/
   DKIM/DMARC.
4. В `docs/README.md` обновить «Открытые вопросы»: доставка теперь через
   MAX Bot API в канал руководителя; нужны `MAX_BOT_TOKEN`, `MAX_CHAT_ID`,
   сертификат Минцифры и тестовый канал для staging. SMTP/SPF/DKIM/DMARC больше
   не используются.
5. В `tools/tests/README.md` описать запуск статики через `PORT=8899 npm start`
   (Node отдаёт и статику, и API), новые тесты фронтенда и требование **Node
   22+** для CDP-тестов (сервер — Node 20+).
6. В шапке `tools/tests/test-form.mjs` заменить комментарий про PHP/Node на
   актуальный: API — `POST /api/feedback`, тест подменяет `fetch`.
7. В `ИНСТРУКЦИЯ_REG_RU.txt` либо переписать под Node-деплой, либо удалить после
   cutover. Node static обязан отдавать этот файл как `404` до удаления.
8. Не менять `catalog.js`, `images.js`, `assets/data/workshops.json`.

**Проверка:**

- `grep -n "styles.css?v=\|main.js?v=" index.html` показывает новые версии.
- Документация не ссылается на старые имена полей.

**Готово, если:** после деплоя браузер не держит старый JS/CSS из-за
`immutable`-кэша.

## F9. Тесты фронтенда

**Файл:** `tools/tests/test-form.mjs` (расширить).

**Цель:** проверять контракт, а не только ветки ответа.

**Действия:**

1. Оставить существующие проверки успеха, `503`, сети, `stored`. Заменить
   жёсткую дату `2026-12-01T12:00` на вычисляемую в будущем:
   `Date.now() + 7 * 86400000`, форматировать **в `Europe/Saratov`** в
   `YYYY-MM-DDTHH:mm` (для `date`) и `YYYY-MM-DD` (для `eventDate`). Иначе после
   наступления текущей даты `date.min` заблокирует отправку и старые проверки
   упадут, а в не-Самарской TZ даты разъедутся с сервером.
2. Проверить, что `modalForm.action` указывает на `/api/feedback` (а не
   `send.php`), и что запрос уходит `POST` с `Content-Type: application/json`.
3. Добавить хелпер открытия и заполнения режима. Открывать явно:
   `openForm('booking')`, `openForm('event')`, `openForm('certificate')`
   (не полагаться на кнопки). Заполнять поля после открытия, когда `fieldset`
   уже включён:
   - booking: `name`, `phone`, `email`, `people`, `date`, `personalDataConsent`;
   - event: `name`, `phone`, `email`, `format` (выбрать
     `Детский день рождения`), `guests`, `eventDate`, `place`,
     `personalDataConsent`;
   - certificate: `name`, `phone`, `email`, `sum`, `personalDataConsent`.
4. Подменить `fetch` так, чтобы сохранять `JSON.parse(opts.body)` в
   `window.__sentPayload` и возвращать успех.
5. Проверить payload:
   - booking: есть `workshop`, `people`, `date`; нет `format`, `guests`,
     `eventDate`, `place`, `sum`, `eventName`, `eventPhone`, `eventEmail`,
     `certName`, `certPhone`, `certEmail`, `eventComment`;
   - event: есть `format`, `guests`, `eventDate`, `place`; нет `workshop`,
     `people`, `date`, `sum`;
   - certificate: есть `sum`; нет `workshop`, `people`, `date`, `format`,
     `guests`, `eventDate`, `place`;
   - всегда есть `formType`, `_honey`, `name`, `phone`, `email`, `contact`,
     `comment`, `personalDataConsent`;
   - нет `Тип заявки` и `Согласие на обработку персональных данных`.
6. Проверить `fieldset`:
   - booking: event/cert `disabled === true`, booking `disabled === false`;
   - event: booking/cert `disabled === true`;
   - certificate: booking/event `disabled === true`.
7. Проверить сброс после успеха:
   - после success закрыть и снова открыть форму;
   - `name`, `phone`, `email`, `comment`, `people`, `date`, `sum` пустые;
   - `personalDataConsent.checked === false`;
   - `success` скрыт, форма видима.
8. Проверить сообщение сервера:
   - `422` с `{success:false,message:'Укажите корректный номер телефона.',field:'phone'}`
     → warning содержит этот текст, `document.activeElement.name === 'phone'`,
     `phone.getAttribute('aria-invalid') === 'true'`.
   - `503` с сообщением → warning содержит его.
9. Проверить таймаут без ожидания 25 с: подменить `fetch` на функцию, которая
   бросает `new DOMException('Aborted','AbortError')`, и убедиться, что текст
   содержит «не ответил вовремя» (логика ветки, не таймер).
10. Проверить `aria-busy`: управляемый промис; после `requestSubmit()` атрибут
   `true`, после резолва — отсутствует.
11. Проверить отсутствие `value` у `people`/`guests`; после
    `openForm('booking')` — непустой `date.min`, после `openForm('event')` —
    непустой `eventDate.min`; пустой первый пункт `format`.
12. Проверить количество цифр телефона: 9 и 16 цифр блокируются клиентом,
    10/11/15 проходят. Для 9 цифр использовать значение, проходящее `pattern`,
    например `1 2 3 4 5 6 7 8 9`, чтобы сработала именно проверка количества
    цифр, а не нативный `pattern`.
13. Проверить инварианты F2/F4/F5:
    - закрыть и снова открыть booking без отправки → введённые common-поля
      сохранились (черновик), `workshopTitle` показывает выбранное/fallback;
    - открыть booking без названия → `workshopTitle` = «Помогите выбрать
      мастер-класс», `workshopInput.value === ''`;
    - после ошибки и ввода в поле → `formError` скрыт, `aria-invalid` и
      `aria-describedby="formError"` сняты;
    - `blur` телефона `8 908 540-38-88` → `+7 (908) 540-38-88`;
    - после успеха `formType.value === ''`, `guests`/`place` пустые;
    - после таймаута кнопка снова активна;
    - во время запроса кнопка `disabled === true`, после — `false`;
    - сервер вернул `field` скрытого/выключенного поля → фокус на
      `formError`, не на скрытом поле;
    - сообщение сервера с `<b>текст</b>` отображается как текст, без HTML.
14. Для новых асинхронных проверок использовать polling/контролируемый промис,
    а не фиксированный `sleep`; существующие `sleep(250)` не расширять.
15. Проверить отсутствие ошибок в консоли (`errors`).

**Проверка:** `node tools/tests/test-form.mjs` — все пункты `ok`, exit code 0.

**Готово, если:** тест падал бы на старом коде из-за мусорных полей и отсутствия
сброса.

## F10. Скриншоты формы

**Файл:** новый `tools/tests/screenshots-form.mjs` (рекомендуется).

**Действия:**

1. Использовать `withBrowser` из `./cdp.mjs`; `mkdirSync(OUT, { recursive: true })`.
2. Один процесс на ширину (как `screenshots.mjs`): `SHOT_W`, `SHOT_H`, `SHOT_TAG`,
   `SHOT_OUT`, `CDP_URL`. В `beforeNavigate` вызвать
   `Emulation.setDeviceMetricsOverride({ width: W, height: H, deviceScaleFactor: 1, mobile: false })`.
3. Для каждого режима:
   - `openForm(mode)`, дождаться `requestAnimationFrame` дважды;
   - вернуть из `evaluate` **абсолютные** координаты:
     `(() => { const r = document.querySelector('#modal .modal-card').getBoundingClientRect(); return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height }; })()`;
   - `Page.captureScreenshot({ format: 'png', captureBeyondViewport: false,
     clip: { ...rect, scale: 1 } })`; `window.scrollX` в Node-скрипте не
     использовать;
   - сохранить в `join(OUT, \`form-${TAG}-${mode}-${W}.png\`)`.
4. Если карточка выше вьюпорта, увеличить `SHOT_H` или использовать
   `captureBeyondViewport: true` с clip по `rect` — зафиксировать один вариант в
   коде.
5. Не менять существующий `screenshots.mjs`.
6. В `tools/tests/README.md` описать запуск и переменные `SHOT_OUT`, `SHOT_TAG`.

**Проверка:** снимки непустые, карточка не обрезана, на 390 px нет
горизонтального скролла.

**Готово, если:** можно сравнить «до/после» для каждого режима.

## F11. Юридические страницы

**Файлы:** `privacy.html`, `consent.html`, при необходимости
`user-agreement.html`.

**Почему:** сейчас там описаны `send.php` и доставка по электронной почте.
После перехода на MAX это неверно; в канал уходят имя, телефон, email и
комментарий.

**Действия:**

1. Найти в `privacy.html`/`consent.html` упоминания `send.php`, «электронной
   почты», «почтового сервиса», «сторонней почтовой службы».
2. Заменить на: заявка передаётся оператору через **приватный канал MAX** с
   помощью MAX-бота; MAX — техническая платформа/канал передачи, не рекламный
   обработчик.
3. В «Получатели»/«Передача данных» указать MAX как канал/платформу, если
   формулировка политики этого требует.
4. Обновить дату редакции.
5. Не выдумывать сроки хранения и правовые основания — оставить существующие
   или согласовать с владельцем.
6. Ссылки `consent.html`/`privacy.html` в форме не менять.

**Проверка:**

- `grep -niE "send\\.php|почтов(ый|ого) сервис|по электронной почте|письмо
  направляется|почтовые провайдеры" privacy.html consent.html` не находит
  старых описаний **доставки**.
- Контактный email и «email как собираемое поле» могут остаться — их не
  удалять.
- В тексте есть MAX-канал и приватность канала.
- Владелец подтвердил формулировки до production-cutover.

**Готово, если:** юридические тексты не противоречат фактическому маршруту
данных.

---

# 2. Бэкенд на Node.js + MAX Bot API

## B1. Runtime, структура проекта и зависимости

**Цель:** заменить `send.php` на Node.js-сервис, который отдаёт статику,
принимает заявки на `POST /api/feedback` и отправляет событие
`feedback.created` в канал MAX.

**Файлы:**

- новый `package.json`, `package-lock.json`;
- новый `.env.example`;
- новый `server/index.js` — bootstrap;
- новый `server/app.js` — HTTP + статика + API;
- новый `server/config.js` — env и валидация;
- новый `server/validate.js` — контракт полей;
- новый `server/render.js` — текст сообщения MAX;
- новый `server/max.js` — клиент MAX Bot API;
- новый `server/max-cli.js` — `max:check`, `max:chat-id`, `max:send-test`;
- новый `server/test/config.test.js`;
- новый `server/test/max.test.js`;
- новый `server/test/max-cli.test.js`;
- новый `server/test/validate.test.js`;
- новый `server/test/render.test.js`;
- новый `server/test/app.test.js`;
- новый `server/test/static.test.js`;
- новый `deploy/uyut-api@.service`;
- новый `deploy/uyut-api-staging.service`;
- новый `deploy/nginx.node.conf`;
- новый `deploy/nginx.apache.conf`;
- новый `deploy/active.conf`;
- новый `deploy/upstream.conf`;
- новый `deploy/cutover.sh`, `deploy/release.sh`, `deploy/rollback.sh`;
- новый `deploy/uyut.env.example`, `deploy/uyut.env.staging.example`.

**Действия:**

1. `package.json`:

```json
{
  "name": "uyut-site",
  "private": true,
  "type": "module",
  "engines": { "node": ">=20" },
  "scripts": {
    "start": "node server/index.js",
    "start:local": "node --env-file=.env server/index.js",
    "dev": "node --env-file=.env --watch server/index.js",
    "test": "node --test server/test/*.test.js",
    "max:check": "node --env-file=.env server/max-cli.js check",
    "max:chat-id": "node --env-file=.env server/max-cli.js chat-id",
    "max:send-test": "node --env-file=.env server/max-cli.js send-test"
  },
  "dependencies": {
    "sirv": "^3.0.2"
  }
}
```

2. `npm install`, закоммитить `package-lock.json`.
3. `.gitignore`: `.env`, `node_modules/`, `npm-debug.log*`.
4. Не добавлять Express, dotenv, SDK MAX. Node 20 даёт `fetch`,
   `AbortSignal.timeout`, `node:test`, ESM.
5. `server/index.js` — только bootstrap: конфиг, MAX-клиент, handler,
   `http.createServer`, graceful shutdown.
6. `server/app.js` — `createHandler({ config, maxClient, logger = console,
   now = Date.now, rateLimiter })`; статика только из `config.publicDir`.
   `now`/`rateLimiter` — тестовые seam'ы для лимита и времени.
7. `server/config.js` — `loadConfig(env = process.env)`.
8. `server/validate.js` — `ValidationError`, `validatePayload`,
   `normalizePhone`, `isEmail`, `readField`.
9. `server/render.js` — `renderMaxMessage(data, { now } = {})`.
10. `server/max.js` —
    `createMaxClient(config, { fetchImpl, sleep, timeoutMs, logger = console } = {})`.
11. `server/max-cli.js` — одноразовые команды (детали в B6.7–B6.9):
    - `check [--chat-id <id>]` → `/me` + `/chats/{id}/members/me`;
    - `chat-id` → `GET /updates?timeout=90` с `marker`/`types=bot_added`;
    - `send-test [--chat-id <id>]` → фиксированное сообщение.
12. Тесты не импортируют `server/index.js`; только `app.js`, `validate.js`,
    `render.js`, `max.js`, `max-cli.js`.
13. Старые PHP-файлы не удалять до cutover (B9).

**Проверка:**

- `node --version` — 20+.
- `npm ci` — без ошибок.
- `node --check server/*.js` — без синтаксических ошибок.
- `npm test` — запускается.

**Готово, если:** проект ставится и запускается без PHP и без SMTP.

## B2. Конфигурация, секреты и MAX

**Файл:** `server/config.js`, `.env.example`.

**Переменные:**

| Переменная | Обяз. | Пример | Смысл |
|---|---:|---|---|
| `PORT` | нет | `3000` | порт Node |
| `HOST` | нет | `127.0.0.1` | bind; в продакшене только localhost |
| `SITE_ORIGIN` | да в prod | `https://uyutengels.ru` | разрешённый Origin |
| `PUBLIC_DIR` | нет | `/var/www/uyut/releases/<sha>` | корень статики |
| `NODE_ENV` | нет | `production` | режим |
| `MAX_BOT_TOKEN` | да | `...` | токен бота, секрет |
| `MAX_CHAT_ID` | да | `-123456789012345` | ID канала/чата, **строкой** |
| `MAX_MIN_INTERVAL_MS` | нет | `600` | не чаще 2 сообщений/сек (запас) |
| `MAX_QUEUE_LIMIT` | нет | `20` | максимум ожидающих событий |
| `MAX_QUEUE_WAIT_MS` | нет | `10000` | жёсткий дедлайн ожидания в очереди |
| `MAX_REQUEST_TIMEOUT_MS` | нет | `10000` | таймаут одного запроса |
| `TRUST_PROXY` | нет | `1` | доверять `X-Forwarded-For` (только за nginx) |
| `RATE_LIMIT_MAX` | нет | `20` | заявок на IP за окно |
| `RATE_LIMIT_WINDOW_MS` | нет | `600000` | окно лимита, 10 минут |

`MAX_API_BASE` не выносить в env: это фиксированный
`https://platform-api2.max.ru`. Для тестов клиент принимает `fetchImpl`.

**Действия:**

1. `loadConfig(env)`:
   - `port = Number(env.PORT ?? 3000)`, целое 1–65535;
   - `host = env.HOST || '127.0.0.1'`;
   - `publicDir = env.PUBLIC_DIR || process.cwd()`;
   - `nodeEnv = env.NODE_ENV || 'development'`;
   - `siteOrigin = env.SITE_ORIGIN || ''`; если задан — `new URL()` в
     `try/catch`, сохранить **`url.origin`** (без пути и trailing slash); в
     `production` требовать `https:` и непустой `SITE_ORIGIN`;
   - `maxToken = String(env.MAX_BOT_TOKEN || '').trim()`; отклонить пустой и
     содержащий `\r`/`\n` (header injection);
   - `maxChatId = String(env.MAX_CHAT_ID || '').trim()`; валидировать
     `/^-?\d{1,19}$/` и диапазон int64 через `BigInt`; **не** приводить к
     `Number`;
   - `maxMinIntervalMs = Number(env.MAX_MIN_INTERVAL_MS ?? 600)`, целое ≥ 600
     (граница 2 msg/s с запасом);
   - `maxQueueLimit = Number(env.MAX_QUEUE_LIMIT ?? 20)`, целое 1–100;
   - `maxQueueWaitMs = Number(env.MAX_QUEUE_WAIT_MS ?? 10000)`, целое
     1000–15000; `maxQueueWaitMs + maxRequestTimeoutMs < 25000`;
   - `maxRequestTimeoutMs = Number(env.MAX_REQUEST_TIMEOUT_MS ?? 10000)`,
     целое 1000–20000;
   - `trustProxy = env.TRUST_PROXY === '1'`;
   - `rateLimitMax = Number(env.RATE_LIMIT_MAX ?? 20)`, целое 1–100;
   - `rateLimitWindowMs = Number(env.RATE_LIMIT_WINDOW_MS ?? 600000)`, целое
     60000–3600000;
   - `maxConfigured = Boolean(maxToken && maxChatId)`.
2. Если `maxConfigured === false`, сервер стартует, но API отвечает `503`
   «Отправка заявок пока не настроена…»; в лог — предупреждение без токена.
3. `.env.example`:

```dotenv
PORT=3000
HOST=127.0.0.1
SITE_ORIGIN=https://uyutengels.ru
PUBLIC_DIR=/var/www/uyut/releases/CHANGE_ME
NODE_ENV=production
MAX_BOT_TOKEN=
MAX_CHAT_ID=
MAX_MIN_INTERVAL_MS=600
MAX_QUEUE_LIMIT=20
MAX_QUEUE_WAIT_MS=10000
MAX_REQUEST_TIMEOUT_MS=10000
TRUST_PROXY=1
RATE_LIMIT_MAX=20
RATE_LIMIT_WINDOW_MS=600000
```

Пустые `MAX_BOT_TOKEN`/`MAX_CHAT_ID` должны давать
`maxConfigured === false`; значения из примера не должны выглядеть рабочими.
4. Секреты — только `EnvironmentFile`/`.env`, права `600`. Не коммитить.
5. Не логировать `MAX_BOT_TOKEN`, `MAX_CHAT_ID` целиком, текст события,
   телефон/email.
6. **Сертификат Минцифры.** `platform-api2.max.ru` подписан Russian Trusted
   Root CA / Sub CA, которых нет в Node по умолчанию:
   - скачать root и sub CA с `gu-st.ru` (linux russian trusted root/sub CA);
   - если файлы DER, конвертировать:
     `openssl x509 -inform DER -in root.cer -out root.pem` (то же для sub);
   - собрать один PEM: `cat root.pem sub.pem > /etc/uyut/certs/russian_trusted.pem`;
     `chmod 644`, владелец/группа с read для `www-data`;
   - в systemd: `Environment=NODE_EXTRA_CA_CERTS=/etc/uyut/certs/russian_trusted.pem`;
   - проверить `openssl s_client -connect platform-api2.max.ru:443 -servername platform-api2.max.ru -CAfile /etc/uyut/certs/russian_trusted.pem -verify_return_error </dev/null`;
   - **никогда** не выставлять `NODE_TLS_REJECT_UNAUTHORIZED=0`.
7. В docs указать: `MAX_BOT_TOKEN`/`MAX_CHAT_ID` — только env, не в git.

**Проверка:**

- Без токена/чата сервер стартует, `/api/feedback` → `503`.
- `MAX_CHAT_ID=-9223372036854775808` проходит regex/BigInt и не теряет точность.
- `MAX_CHAT_ID=9223372036854775808` (вне int64) → ошибка старта.
- `MAX_CHAT_ID=abc`/пустой → `maxConfigured === false`.
- `MAX_BOT_TOKEN` с `\n` → ошибка старта.
- `MAX_QUEUE_WAIT_MS=15000` + `MAX_REQUEST_TIMEOUT_MS=10000` → ошибка
  (сумма ≥ 25 с).
- С `NODE_EXTRA_CA_CERTS` `npm run max:check` проходит TLS.

**Готово, если:** секреты и CA живут в окружении, а конфиг валидируется на
старте.

## B3. HTTP-сервер: маршруты, статика, безопасность

**Файлы:** `server/app.js`, `server/index.js`.

**Порядок маршрутов:**

1. `/api/feedback`: `POST` → заявка; другой метод → `405` + `Allow: POST`.
2. `/api/health`: `GET`/`HEAD` →
   `{status:'ok', maxConfigured:boolean, queueDepth:number,
   activeRequests:number, draining:boolean}`; другой метод → `405` +
   `Allow: GET, HEAD`.
3. Любой другой `/api/*` (включая `/api`, `/api/`) → `404` JSON.
4. Не-API `GET`/`HEAD` → статика.
5. Не-API другой метод → `405`, файл не отдавать.

**Действия:**

1. `createHandler({ config, maxClient, logger = console, now = Date.now,
   rateLimiter })` → async `(req, res)`. `publicDir` только из
   `config.publicDir`. Держать `activeRequests` (инкремент на входе, декремент
   в `finally`) и флаг `draining` для blue-green. **В `activeRequests`
   считать только `/api/feedback`**: health-poll и статика не должны мешать
   drain. Старые статические запросы не создают MAX-события.
2. Все ответы:
   - `X-Content-Type-Options: nosniff`;
   - `Referrer-Policy: strict-origin-when-cross-origin`.
3. API:
   - `Content-Type: application/json; charset=utf-8`;
   - `Cache-Control: no-store`.
4. Статика:
   - только `GET`/`HEAD`; остальные → `405` до `sirv`;
   - `const serve = sirv(publicDir, { dev: config.nodeEnv !== 'production',
     etag: true, setHeaders, onNoMatch: (req, res) => { res.statusCode = 404;
     res.setHeader('Content-Type', 'text/plain; charset=utf-8');
     res.end('404 Not found'); } })`;
   - ждать завершения ответа, а не `next`:
     `await new Promise((resolve, reject) => { res.once('finish', resolve);
     res.once('close', resolve); try { serve(req, res); } catch (e) { reject(e); } })`;
   - если `!res.writableEnded && !res.destroyed` — plain `404 Not found`.
5. Кэш:
   - `\.(css|js)$` → `public, max-age=31536000, immutable`;
   - изображения → `public, max-age=2592000`;
   - `\.(html|json|xml|txt)$` → `no-cache`;
   - остальное → `no-cache`.
6. Deny-list **до** `sirv`, вернуть `404`. Сначала вычислить канонический
   pathname по п.7 (decode один раз, свернуть `/`, отклонить `..`/`%`/`\0`),
   затем проверять deny-list уже по нему:
   - префиксы `/docs`, `/tools`, `/server`, `/node_modules`, `/deploy`, `/.git`;
   - exact: `/.env`, `/.env.*`, `/.gitignore`, `/.htaccess`,
     `/package.json`, `/package-lock.json`, `/opencode.json`,
     `/opencode.jsonc`, `/README.md`, `/send.php`, `/mail-settings.php`,
     `/ИНСТРУКЦИЯ_REG_RU.txt`;
   - расширения: `*.log`, `*.bak`, `*.orig`, `*.save`, `*.swp`, `*.sql`,
     `*.ini`, `*.conf`, `*.sh`, `*.service`, `*.env`, `*.pem`, `*.key`,
     `*.crt`, `*.yml`, `*.yaml`;
   - dot-сегменты запрещены, кроме `/.well-known/`.
7. Канонический путь:
   - если `req.url` начинается с `//` → сразу `404`;
   - `new URL(req.url, 'http://localhost').pathname` (query отбрасывается);
   - `decodeURIComponent` **один раз**; ошибка → `400`;
   - свернуть повторные `/`; отклонить остаточный `%`, `..`, `\0`, `\\` →
     `404`;
   - не переписывать `req.url`; не допускать второго decode в `sirv`.
8. `POST /api/feedback`:
   - если `draining` → `503` (старый цвет на blue-green выводится);
   - Origin (B3.9);
   - rate limit по IP (B7), до чтения тела; `429` + `Retry-After`;
   - тело (B3.10);
   - `validatePayload` (B4);
   - honeypot → `200` без отправки;
   - `renderMaxMessage` (B5); если `truncated` — `logger.warn('max.message_truncated')`
     без PII;
   - `maxClient.send(text)` (B6);
   - `200 {success:true,message:'Заявка передана оператору.'}`.
9. Origin:
   - нет `Origin` → разрешить;
   - есть → `new URL()` в `try/catch`; мусор/`null` → `403`, не `500`;
   - production: только `origin === config.siteOrigin` (полная схема+host);
   - dev/test: host совпадает с `req.headers.host` или `siteOrigin`;
   - иначе `403`.
10. Тело:
    - `Content-Length` > 32768 → `413`; стриминговый лимит тоже;
    - media type ровно `application/json` (с charset) или
      `application/x-www-form-urlencoded`, иначе `415`;
    - `TextDecoder('utf-8', { fatal: true })`; ошибка → `400`;
    - JSON — plain object; form-urlencoded — `URLSearchParams`, повторные
      ключи — последнее значение;
    - тело не логировать.
11. Ошибки:
    - `ValidationError` → `422` + `field`;
    - `MaxNotConfiguredError` → `503` «Отправка заявок пока не настроена.
      Пожалуйста, позвоните в мастерскую.»;
    - `MaxDeliveryError` → `503` «Не удалось отправить заявку. Позвоните в
      мастерскую или повторите попытку позже.»;
    - неизвестное → `500` «Внутренняя ошибка. Позвоните в мастерскую.»;
    - клиенту никогда не отдавать `err.message`, токен, chat id, ответ MAX;
    - в лог — только класс/код (`401`, `403`, `404`, `429`, `5xx`) без текста
      события и PII.
12. Весь handler обернуть в `try/catch`: если заголовки не отправлены — JSON
    `500`; если отправлены — `res.end()`/`res.destroy()`.
13. `server/index.js`:
    - `http.createServer(handler)`;
    - `server.listen(config.port, config.host)`;
    - лог `UYUT listening..., MAX configured: yes/no`;
    - `SIGUSR2`: `draining = true`; новые `/api/feedback` получают `503`,
      статика продолжает работать; `maxClient.close()` отклоняет очередь;
    - `SIGTERM`/`SIGINT`: `server.close()`, `maxClient.close()`, дать активному
      fetch завершиться/таймауту; `process.exit(0)` после close,
      принудительный exit 1 — по таймауту `MAX_REQUEST_TIMEOUT_MS + 5000`; 
    - `unhandledRejection` — лог, не основной обработчик запроса.

**Проверка:**

- `GET /`, `/index.html` → `200`; CSS/JS immutable; картинки 30 дней.
- `GET /docs/README.md`, `/tools/...`, `/server/app.js`, `/.env`,
  `/send.php`, `/mail-settings.php`, `/ИНСТРУКЦИЯ_REG_RU.txt` → `404`
  (включая `?x=1`, `//`, `%2e%2e`, `%252F`, `%5C`, `%00`).
- Битый `%` → `400`.
- `POST /api/feedback` с чужим Origin → `403`.
- `Content-Type: text/plain` → `415`; тело 33 КБ → `413`; битый JSON/UTF-8 →
  `400`.
- `/api/health` не раскрывает токен/chat id.
- `POST /index.html` → `405`.

**Готово, если:** Node отдаёт статику не хуже Apache и не отдаёт служебные
файлы.

## B4. Валидация payload

**Файл:** `server/validate.js`.

**Действия:**

1. `ValidationError extends Error` с `field`, `status = 422` и точным
   `message` из каталога 0.3. Все тексты `422` брать только оттуда.
2. `readField(data, name, label, max, { multiline = false } = {})`:
   - `string` или конечное `number` → строка; иначе `''`;
   - `trim()`, `\r\n?` → `\n`;
   - multiline: `\t` → пробел, удалить
     `/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g`, сохранить `\n`;
   - однострочные: `[\n\t]+` → пробел, удалить те же управляющие;
   - длина `[...value].length`; `> max` → `ValidationError`;
   - `null`/`undefined` → `''`.
3. `validatePayload(data, { now = new Date() } = {})`:
   - honeypot `_honey` — только строка; `trim()`; непусто →
     `{honeypot:true}` до всех проверок;
   - `formType` — `booking`/`event`/`certificate`;
   - `personalDataConsent === 'Да'`;
   - общие: `name` (80), `phone` (25), `email` (254), `contact`, `comment`
     (1500, multiline);
   - обязательные: `name`, `phone`; `format` для event;
   - phone: 10–15 цифр; нормализация `8`/`7` → `+7 (XXX) XXX-XX-XX`;
   - email: пусто или HTML5-regex + ≤254; email — **контакт в событии**, не
     адрес отправки;
   - `format` только event: пять значений;
   - `contact`: пусто → `Телефон`; иначе только `Телефон`/`Telegram`;
     неизвестное → `422`;
   - `people` только booking: `/^\d+$/`, 1–50;
   - `guests` только event: `/^\d+$/`, 2–100;
   - `sum` только certificate: `/^\d+$/`, 500–100000, `(sum-500)%100===0`;
   - `date` только booking: `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$`, календарь,
     `Europe/Saratov`, не в прошлом (текущая минута ок);
   - `eventDate` только event: `^\d{4}-\d{2}-\d{2}$`, не раньше сегодня;
   - сравнение дат — **строками**: `date` с
     `nowInSaratov().ymd + 'T' + nowInSaratov().hm`, `eventDate` с
     `nowInSaratov().ymd`. Не использовать `new Date('YYYY-MM-DDTHH:mm')`:
     он возьмёт TZ сервера/UTC и даст ложные `422`;
   - `workshop` только booking ≤120, пусто допустимо;
   - `place` только event ≤200;
   - чужие поля не читать/не валидировать;
   - вернуть нормализованный объект без лишних ключей.
4. `nowInSaratov` через `Intl.DateTimeFormat('en-CA', { timeZone:
   'Europe/Saratov', ..., hourCycle:'h23' })` + `formatToParts`.
5. Не добавлять обязательность `email`, `people`, `guests`, `sum`, `date`.
6. Не обрезать молча: только `422`.

**Проверка:** unit-тесты B8 покрывают границы, даты, чужие поля, honeypot.

**Готово, если:** Node-валидация повторяет контракт 0.2.

## B5. Событие для MAX: текст сообщения

**Файл:** `server/render.js`.

**Действия:**

1. `renderMaxMessage(data, { now = new Date() } = {})` → `{ text, truncated }`.
   `truncated` — boolean; логирование делает `app.js`, не render.
2. Карта типов:

```js
const TYPE_LABELS = {
  booking: 'Запись на мастер-класс/курс',
  event: 'Заявка на мероприятие',
  certificate: 'Заявка на подарочный сертификат',
};
```

3. Текст:

```text
Событие: feedback.created
Новая заявка · <TYPE_LABELS[type]>
Дата заявки: <DD.MM.YYYY HH:mm> (Europe/Saratov)

Имя: ...
Телефон: ...
E-mail: ...            (если есть)
Способ связи: ...      (если есть)
Мастер-класс: ...      (booking; всегда, пусто → «не выбран — нужна помощь»)
Количество участников: ...
Желаемые дата и время: ...
Формат мероприятия: ... (event)
Количество гостей: ...
Желаемая дата: ...
Место проведения: ...
Сумма сертификата: ...  (certificate)
Комментарий: ...        (если есть)

Согласие на обработку персональных данных: получено.
```

4. Пустые необязательные строки не печатать; `Мастер-класс` для booking —
   всегда.
5. Все значения — plain text, без `format: markdown/html`, чтобы `*`, `_`,
   `<` из пользовательского текста не ломали разметку.
6. Каждое значение — одной строкой (`\r?\n` → пробел).
7. `text.length` ≤ 4000. При превышении (не должно быть при лимитах 0.2)
   обрезать до 3997 + `…` и вернуть `truncated: true`; `app.js` пишет в лог
   `max.message_truncated` без PII.
8. Не включать IP, User-Agent, URL, токен, chat id.
9. Событие не содержит вложений — только текст.

**Проверка:** `render.test.js` — три режима, пустой/заполненный workshop,
переносы строк, дата, отсутствие чужих полей, длина ≤4000.

**Готово, если:** в канал уходит читаемое событие без полей чужого режима.

## B6. Клиент MAX Bot API

**Файл:** `server/max.js`.

**API (актуально на 2026):**

- base: `https://platform-api2.max.ru` (старый `platform-api.max.ru` не
  использовать);
- auth: заголовок `Authorization: <MAX_BOT_TOKEN>` (токен **не** в query);
- отправка: `POST /messages?chat_id=<id>&disable_link_preview=true`;
- тело: `{ "text": "..." }`;
- `notify` для канала не выключать (по умолчанию `true`);
- лимит: **2 сообщения/сек в один чат/канал**;
- текст: до 4000 символов;
- коды: `200` успех, `401` токен, `403` нет доступа/бот не админ, `404` чат не
  найден, `429`/`5xx` — временная ошибка;
- TLS: сертификат Минцифры (B2.6).

**Действия:**

1. `createMaxClient(config, { fetchImpl = fetch, sleep = ms => new Promise(...),
   timeoutMs = config.maxRequestTimeoutMs, logger = console } = {})`.
2. `MaxNotConfiguredError` и `MaxDeliveryError` — отдельные классы.
3. `send(text)`:
   - если `!config.maxConfigured` → `MaxNotConfiguredError`;
   - если `text.length > 4000` → `MaxDeliveryError('too_long')`;
   - очередь: сериализовать отправки; `enqueuedAt = Date.now()`;
   - если очередь > `MAX_QUEUE_LIMIT` → `MaxDeliveryError('queue_full')`;
   - при извлечении из очереди: если `Date.now() - enqueuedAt >
     MAX_QUEUE_WAIT_MS` → `MaxDeliveryError('queue_timeout')` **без отправки**;
   - между запросами не меньше `MAX_MIN_INTERVAL_MS` (600 мс);
   - явный `AbortController` + `setTimeout`; `clearTimeout` в `finally`:
     `AbortSignal.timeout()` не даёт очистки таймера;
   - `fetchImpl(`${base}/messages?chat_id=${encodeURIComponent(chatId)}&disable_link_preview=true`, {
     method:'POST',
     headers:{ 'Authorization': token, 'Content-Type':'application/json' },
     body: JSON.stringify({ text }),
     signal: controller.signal,
     })`;
   - **всегда прочитать тело ответа** (`await response.text()`), чтобы не
     течь сокетами; если JSON и `success === false` — ошибка;
   - `200` + `success !== false` → успех;
   - `401` → `MaxNotConfiguredError` (токен);
   - `403`/`404`/`400`/unknown 4xx → `MaxDeliveryError('access')` или
     `('payload')` по коду;
   - `429`/`5xx`/network/timeout → `MaxDeliveryError('delivery')`;
   - **без автоматического retry**: повтор может создать дубль; пользователь
     увидит `503` и сможет повторить. Зафиксировать это поведение.
4. `queueDepth()` — длина очереди + активная отправка; используется в
   `/api/health` и `release.sh` для drain.
5. `close()` — отклонить все ожидающие элементы `MaxDeliveryError('shutdown')`;
   вызывать в graceful shutdown. Уже начатый `fetch` не отменять, дать ему
   завершиться/таймауту.
6. Не логировать текст, токен, chat id, email/телефон. Логировать только
   `status`/`code`; ошибки `4xx` — с `response` body `code` (без message с PII).
7. `max:check [--chat-id <id>]` (`server/max-cli.js`):
   - `GET /me` с `Authorization`;
   - если задан `MAX_CHAT_ID` или `--chat-id`: `GET
     /chats/{chatId}/members/me` — проверить `is_admin` и право `write`
     (в старом API `post_edit_delete_message`) для канала; без `--chat-id`
     брать `MAX_CHAT_ID`, с `--chat-id` — тестовый канал;
   - без chat id проверять только `/me`; печатает
     `username`/`name`/`is_admin`/`permissions`, не токен.
8. `max:send-test [--chat-id <id>]` — отправить фиксированный текст
   `Проверка связи УЮТ` в указанный/`MAX_CHAT_ID` канал; использовать на
   staging и production перед cutover.
9. `max:chat-id`:
   - цикл `GET /updates?timeout=90&types=bot_added` (long polling — только для
     разработки/одноразового получения ID), передавать `marker` между
     запросами, затем фильтр `update_type === 'bot_added'`;
   - печатает **все** `bot_added`, `chat_id` строкой, `is_channel`; для канала
     руководителя использовать `is_channel: true`;
   - перед long polling проверить `GET /subscriptions`; если webhook уже
     настроен, long polling недоступен — удалить подписку или использовать
     webhook;
   - запускать **до** добавления бота в канал: сначала
     `npm run max:chat-id`, потом добавить бота администратором;
   - если бот уже добавлен и `bot_added` не пришёл: вывести инструкцию
     «удалите бота из канала и добавьте заново администратором» либо
     использовать webhook; выйти с кодом 2, не печатать случайный ID;
   - `chat_id` и `marker` из JSON извлекать regex по сырому тексту (int64
     нельзя пропускать через `JSON.parse`);
   - не запускать в production как постоянный процесс: для production
     обновления не нужны, только отправка.
10. Health `/api/health` возвращает `maxConfigured`, `queueDepth`,
    `activeRequests`, `draining`; не пингует MAX на каждый запрос.
11. Бот должен быть **администратором канала** с правом публикации; иначе
    `403`. Токен — из MAX Business (регистрация на владельце).

**Проверка:** `max.test.js` с fake `fetchImpl`:
- URL/метод/заголовок/тело/`chat_id` строкой;
- `200` → успех; `200 {success:false}` → `MaxDeliveryError`;
- `401` → `MaxNotConfiguredError`;
- `400/403/404/429/500` → `MaxDeliveryError`;
- timeout/network → `MaxDeliveryError`; fake fetch уважает `init.signal`
  (`AbortError`), таймер очищен;
- очередь: 3 вызова → интервалы ≥600 мс; `MAX_QUEUE_WAIT_MS` → `queue_timeout`;
  лимит очереди → `queue_full`; `close()` отклоняет ожидающие;
- текст 4001 → `too_long`;
- токен не в URL, не в логах; тело ответа всегда прочитано.

**Готово, если:** событие уходит в канал только после `200` MAX, а сбой не
раскрывает секреты и не вешает запрос.

## B7. Лимит заявок по IP (включён по умолчанию)

**Почему:** публичная форма пишет в приватный канал; без лимита скрипт может
забить очередь и спамить руководителя.

**Действия:**

- 20 заявок / 10 минут на IP (`RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_MS`);
- `Map` в памяти процесса, без файлов/БД; старые записи чистить;
- IP: `req.socket.remoteAddress`; `X-Forwarded-For` — **только** при
  `TRUST_PROXY=1` (за nginx); иначе все клиенты будут одним IP;
- при превышении — `429`, `Retry-After`, фиксированный JSON;
- лимит применять до чтения тела, чтобы не тратить ресурсы;
- тест с fake clock: 21-й запрос → `429`, после окна → снова ок;
- не логировать IP; NAT/офисы могут делить IP — при ложных срабатываниях
  поднять лимит, но не отключать без решения владельца.

## B8. Тесты Node.js

**Файлы:** `server/test/config.test.js`, `server/test/max.test.js`,
`server/test/max-cli.test.js`, `server/test/validate.test.js`,
`server/test/render.test.js`, `server/test/app.test.js`,
`server/test/static.test.js`.

**Инструменты:** `node:test`, `node:assert/strict`, `http`, `fetch`.
Никаких jest/vitest/supertest.

**Действия:**

1. `config.test.js`:
   - `.env.example` → `maxConfigured === false`;
   - `MAX_BOT_TOKEN` без `MAX_CHAT_ID` → false;
   - `MAX_CHAT_ID=abc`/пустой/вне int64 → false/ошибка;
   - `MAX_CHAT_ID=-9223372036854775808` → true и не теряет точность;
   - `MAX_BOT_TOKEN` с `\n` → ошибка;
   - `MAX_MIN_INTERVAL_MS=100/500` → ошибка (минимум 600);
   - `MAX_QUEUE_LIMIT=0/101` → ошибка;
   - `MAX_QUEUE_WAIT_MS=15000` + `MAX_REQUEST_TIMEOUT_MS=10000` → ошибка
     (сумма ≥25 с);
   - `SITE_ORIGIN=https://uyutengels.ru/` → `origin ===
     https://uyutengels.ru`; пустой в dev → ок; production/http/`www` mismatch
     → ошибка/403 по конфигу;
   - `TRUST_PROXY`/`RATE_LIMIT_*` валидируются.
2. `max.test.js` (fake fetch):
   - `200` → успех; проверены URL
     `platform-api2.max.ru/messages?chat_id=...&disable_link_preview=true`,
     `Authorization` без `Bearer`, `Content-Type`, body `{text}`;
   - `200 {success:false}` → `MaxDeliveryError`;
   - `400`/`401`/`403`/`404`/`429`/`500` → соответствующая ошибка
     (`400` → delivery/payload, `401` → not configured, `403/404` → access);
   - тело ответа прочитано на всех ветках (fake `response.text` вызван);
   - timeout: fake fetch ждёт `init.signal`, при abort бросает
     `DOMException('Aborted','AbortError')`, `timeoutMs:20` →
     `MaxDeliveryError`; `clearTimeout` вызван;
   - очередь: 3 сообщения, fake `sleep` фиксирует ≥600 мс; `MAX_QUEUE_WAIT_MS`
     → `queue_timeout` без вызова fetch; переполнение → `queue_full`;
   - `close()` отклоняет ожидающие `shutdown`;
   - `queueDepth()` учитывает ожидающие + активную;
   - текст 4001 → `too_long`;
   - токен/chat id не попадают в лог/URL (кроме chat_id в query — он не секрет,
     но не логировать).
3. `max-cli.test.js`:
   - `GET /updates` с `"chat_id": -9223372036854775808` извлекается строкой
     без потери точности;
   - `marker` int64 сохраняется строкой;
   - `bot_added` с `is_channel:true` печатается; `is_channel:false` — нет;
   - `GET /subscriptions` с webhook → понятная ошибка/инструкция;
   - `max:send-test` не печатает токен; npm-скрипт `max:send-test`
     зарегистрирован и запускается.
4. `validate.test.js`:
   - границы: name 80/81, phone 25/26 и 9/10/11/15/16 цифр, email 254/255,
     comment 1500/1501, place 200/201, workshop 120/121, people 0/1/50/51,
     guests 1/2/100/101, sum 100/500/550/2000/100000/100001;
   - `format` пять значений + неизвестный; `contact` три варианта;
   - даты: прошлое/`now-1`/`now+1`, вчера/`today+1`, мусор, `2026-02-30`;
   - чужие поля игнорируются (booking + невалидные format/guests/sum/date);
   - honeypot без formType → `{honeypot:true}`;
   - consent/name/phone/formType;
   - `readField`: string/number/array/object, `\r\n`, `\t`, control chars,
     emoji, лимит.
5. `render.test.js`:
   - три режима: точный заголовок `Событие: feedback.created` +
     `Новая заявка · ...`, только свои строки;
   - booking пустой/заполненный workshop;
   - comment с `\n` → пробел;
   - «Дата заявки» в `Europe/Saratov` (фиксированный `now`);
   - нет чужих полей/IP/User-Agent;
   - длина ≤4000.
6. `app.test.js`:
   - создать handler/config, `server.listen(0)`, затем взять фактический порт
     из `server.address().port`; если нужен точный `siteOrigin`, выставить его
     в config после listen до запросов; для большинства запросов Origin не
     ставить;
   - fake `maxClient` записывает `text`, умеет бросать
     `MaxNotConfiguredError`/`MaxDeliveryError`/`Error`;
   - fake `logger` собирает сообщения; нет PII/секретов;
   - rate-limit сбрасывать между сценариями (inject clock/clear map);
   - матрица:
     - `GET /api/health` → `200 {status:'ok', maxConfigured:true,
       queueDepth:0, activeRequests:0, draining:false}`; `HEAD /api/health` →
       200; `POST /api/health` → 405 `Allow: GET, HEAD`;
     - health не учитывает сам себя: при медленном `/api/feedback`
       `activeRequests:1`, в покое `0`; медленная статика/health не увеличивают
       `activeRequests`;
     - `/api`, `/api/` → `404` JSON; `GET /api/unknown` → 404 JSON;
     - `GET /api/feedback` → `405 Allow: POST`;
     - Origin отсутствует/совпадает → ок; чужой/`null`/мусор → `403`;
     - `Content-Type: text/plain/json-patch+json/multipart` → `415`;
     - битый JSON/UTF-8, JSON array/null → `400`;
     - form-urlencoded с duplicate keys → валиден (последнее значение);
     - тело >32 КБ (включая chunked) → `413` с точным текстом;
     - rate limit: 21-й запрос → `429` + `Retry-After`;
     - honeypot без formType → `200`, maxClient не вызван;
     - validation matrix из B4 → `422` + `field` + точный текст из 0.3;
     - валидные booking/event/certificate → `200`, ровно один вызов MAX,
       текст содержит `Событие: feedback.created` и нужные строки;
     - `maxConfigured:false` → `503` фиксированный текст;
     - `MaxDeliveryError` → `503`; `Error` → `500` JSON без трейса;
     - в 503 нет токена/chat id/текста события/MAX-ответа;
     - `Content-Type`/`no-store`/нет `stored`/`field` только у `422`;
     - `SITE_ORIGIN` с trailing slash не ломает Origin.
7. `static.test.js`:
   - fixture: `index.html`, CSS/JS/картинка, `docs/README.md`,
     `tools/test.mjs`, `server/app.js`, `node_modules/pkg/index.js`,
     `deploy/uyut.env.example`, `deploy/uyut-api@.service`, `.env`,
     `.env.production`, `.gitignore`, `.htaccess`, `.well-known/security.txt`,
     `package.json`, `package-lock.json`, `opencode.jsonc`, `README.md`,
     `send.php`, `mail-settings.php`, `ИНСТРУКЦИЯ_REG_RU.txt`, `error.log`,
     `backup.bak`, `old.orig`, `save.save`, `swap.swp`, `dump.sql`,
     `local.ini`, `app.conf`, `script.sh`;
   - handler `nodeEnv:'test'` и `production`;
   - `GET /`/`index.html` → 200;
   - production cache: CSS `?v=15` immutable, image 30d, HTML no-cache;
   - deny-list: чистый, `?x=1`, `%2e%2e`, `%252F`, `//path`, `%5C`, `%00`,
     `/%64ocs/README.md`, `/docs%2FREADME.md`, `/deploy/...`, `HEAD` для
     exact → `404`;
   - `/.well-known/security.txt` → 200 (исключение dot-сегментов);
   - битый `%`/невалидный UTF-8 → `400`;
   - `GET /api/unknown` → `404` JSON;
   - `POST /mail-settings.php`/`POST /index.html` → `405`;
   - `HEAD /` → 200 без тела; `/assets/nope.png` → 404 `404 Not found`;
   - security headers.
8. HTTP-тесты не используют реальный MAX, не читают `.env`.
9. Даты — `Europe/Saratov`, фиксированный `now`; дополнительно прогнать
   `TZ=UTC node --test ...`.
10. `npm test` — зелёный.

**Готово, если:** тесты ловят регресс контракта, MAX-ошибки и раскрытие
служебных файлов.

## B9. Деплой, MAX-бот, миграция и rollback

**Файлы:** `package.json`, `server/*`, `deploy/uyut-api@.service`,
`deploy/uyut-api-staging.service`, `deploy/nginx.node.conf`,
`deploy/nginx.apache.conf`, `deploy/active.conf`, `deploy/upstream.conf`,
`deploy/cutover.sh`, `deploy/release.sh`, `deploy/rollback.sh`,
`deploy/uyut.env.example`, `deploy/uyut.env.staging.example`, `docs/README.md`,
`ИНСТРУКЦИЯ_REG_RU.txt`, `.htaccess` (только если Apache остаётся).

**Предусловия (owner/infra, не код):**

- VPS/тариф с SSH, Node 20+, systemd, nginx/Caddy;
- DNS домена и staging-домена;
- TLS-сертификаты;
- **MAX-бот зарегистрирован владельцем**, токен получен;
- **канал руководителя создан**, бот добавлен администратором с правом
  публикации;
- `MAX_CHAT_ID` получен через `npm run max:chat-id`;
- для staging — отдельный тестовый канал/бот, чтобы не писать руководителю;
- сертификат Минцифры установлен, `NODE_EXTRA_CA_CERTS` задан;
- каталог релиза и `www-data` с read-доступом;
- `EnvironmentFile` с секретами, права `600`.

**Действия:**

1. Release layout и blue-green:
   - `/var/www/uyut/releases/<sha>/`, `current` symlink;
   - blue `3000`, green `3001`;
   - templated `uyut-api@.service`:

```ini
[Unit]
Description=UYUT site + MAX events (%i)
After=network.target

[Service]
WorkingDirectory=/var/www/uyut/releases/%i
ExecStart=/usr/bin/node server/index.js
EnvironmentFile=/etc/uyut/uyut-%i.env
Environment=NODE_EXTRA_CA_CERTS=/etc/uyut/certs/russian_trusted.pem
Restart=always
RestartSec=3
User=www-data
Group=www-data

[Install]
WantedBy=multi-user.target
```

   - `/etc/uyut/uyut-<sha>.env`: `PORT`, `PUBLIC_DIR`, `SITE_ORIGIN`,
     `MAX_BOT_TOKEN`, `MAX_CHAT_ID`, `MAX_*`;
   - `release.sh <sha>`: артефакт из git:
     `git archive <sha> | tar -x -C /var/www/uyut/releases/<sha>` (не rsync
     рабочего дерева; `docs/`, `tools/`, `server/test/`, `deploy/` остаются в
     релизе, но закрыты deny-list) → `npm ci --omit=dev` → env-файл →
     свободный цвет → start → health → отправить старому цвету `SIGUSR2`
     (draining: `kill -USR2 $(systemctl show -p MainPID --value
     uyut-api@<oldsha>)`) → дождаться `activeRequests:0` и `queueDepth:0` у
     старого (таймаут 25 с; иначе abort) → switch `upstream.conf` на новый
     цвет → `nginx -t && reload` → smoke → stop old → `current`;
   - **пока старый дренируется, новые заявки получают `503`** (статика
     работает); окно — до 25 с, для низкого трафика допустимо. Это цена
     гарантии, что два цвета не отправят события одновременно;
   - после переключения новый цвет — единственный отправитель; старый уже
     `activeRequests:0/queueDepth:0`, поэтому 2 msg/s не превышается;
   - при сбое **до** переключения: `systemctl restart uyut-api@<oldsha>`
     (снять draining), stop new; при сбое **после**: вернуть `upstream.conf`,
     restart old, stop new, `exit 1`;
   - при failed health/smoke/`nginx -t` — восстановить предыдущий
     `upstream.conf`, reload, `systemctl restart uyut-api@<oldsha>` (снять
     draining), stop new, `exit 1`; `current` не менять;
   - blue/green не должны одновременно отправлять: старый цвет дренируется до
     переключения; общий лимит MAX 2 msg/s сохраняется.
2. nginx:
   - TLS, `upstream uyut_backend` blue/green;
   - API-локация с JSON-ошибками, чтобы nginx не отдавал HTML:

```nginx
client_max_body_size 64k;

location /api/ {
  proxy_pass http://uyut_backend;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_read_timeout 30s;
  proxy_send_timeout 30s;
  proxy_intercept_errors on;
  error_page 413 = @api_413;
  error_page 502 504 = @api_503;
}
location @api_413 {
  default_type application/json;
  return 413 '{"success":false,"message":"Слишком большой запрос."}';
}
location @api_503 {
  default_type application/json;
  return 503 '{"success":false,"message":"Не удалось отправить заявку. Позвоните в мастерскую или повторите попытку позже."}';
}

location / {
  proxy_pass http://uyut_backend;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
}
```

   - Node всё равно проверяет 32 КБ; nginx 64 КБ — чтобы 33–64 КБ
     обрабатывал Node и вернул JSON;
   - `Host`, `X-Forwarded-*`, `proxy_read_timeout 30s`;
   - staging vhost `stage.uyutengels.ru` → отдельный порт/канал;
   - nginx+TLS должен быть установлен **до** первого cutover: если сейчас TLS
     терминирует Apache, сначала поднять nginx/stream перед Apache, иначе
     `cutover.sh` нечего переключать.
3. Staging:
   - `deploy/uyut.env.staging.example`:
     `NODE_ENV=production`, `PORT=3002`,
     `SITE_ORIGIN=https://stage.uyutengels.ru`,
     `PUBLIC_DIR=/var/www/uyut-stage/releases/<sha>`,
     `MAX_BOT_TOKEN` — staging-бот, `MAX_CHAT_ID` — тестовый канал;
   - staging-релиз содержит новый frontend с `action="/api/feedback"`;
   - `max:check --chat-id <test-chat>` и `max:send-test --chat-id
     <test-chat>` в тестовый канал;
   - только после этого production.
4. Cutover:
   - первый cutover `cutover.sh`: live Apache/PHP-корень не трогать; Node на
     3000, health, `max:check`, `max:send-test` в **тестовый** канал, затем
     одним reload переключить `location /` на Node; при ошибке вернуть PHP;
   - `max:check` должен проверить `/me` и членство/админку в `MAX_CHAT_ID`;
     `max:send-test` — фиксированное сообщение без PII;
   - последующие — `release.sh` blue-green;
   - после smoke отправить тестовое событие в **канал руководителя** и
     убедиться, что оно пришло;
   - F11 (`privacy.html`/`consent.html`) подтверждён владельцем;
   - только после этого удалить `send.php`, `mail-settings.php`;
   - обновить/удалить `ИНСТРУКЦИЯ_REG_RU.txt`;
   - `.htaccess`/Apache: не оставлять Apache раздавать статику; либо вывести
     его, либо все запросы в Node с `ProxyPreserveHost On` и тем же deny-list.
5. Rollback:
   - `rollback.sh` переключает upstream на предыдущий Node-цвет; если
     остановлен — `systemctl start uyut-api@<oldsha>`;
   - `rollback.sh php` — аварийный возврат на старый Apache/PHP-корень; PHP
     `mail-settings.php` — заглушка, доставка не восстановится (ожидаемо
     `503`); это не путь восстановления;
   - для первого cutover предыдущего Node-цвета нет; хранить старый PHP-корень
     до успешного smoke.
6. Логи:
   - stdout/stderr → journald;
   - `journalctl -u 'uyut-api@*' -f`;
   - не логировать текст события, телефон, email, токен, chat id.
7. MAX:
   - `max:check` — токен и TLS;
   - тестовое событие в тестовый канал, затем в канал руководителя;
   - бот должен оставаться администратором канала;
   - при `401` — токен отозван/неверен; при `403` — бот не админ; при `404` —
   неверный `MAX_CHAT_ID`;
   - канал сделать приватным, доступ только у руководителя; публичный канал не
     использовать.
8. Мониторинг:
   - `/api/health` → `maxConfigured:true`;
   - алерт на 5xx и повторяющиеся `401/403` в логах;
   - ручная проверка события после деплоя.
9. Юридически/контентно: выполнить F11 — обновить `privacy.html`/`consent.html`
   под передачу через приватный MAX-канал. Это обязательный gate до
   production-cutover, не «если описаны».

**Проверка:**

- `npm ci --omit=dev` на чистой машине.
- `systemctl start uyut-api@<sha>` → active.
- `curl https://stage.../api/health` и production → 200,
  `maxConfigured:true`.
- `npm run max:check` → имя бота и `is_admin:true`, без токена в выводе.
- `npm run max:send-test` приходит в тестовый канал и в канал руководителя.
- `release.sh` ждёт `queueDepth:0` старого цвета перед переключением.
- `/docs`, `/tools`, `.env`, `send.php`, `mail-settings.php` → 404.
- `release.sh`/`rollback.sh`/failed-smoke на staging.

**Готово, если:** сайт и форма работают на Node, событие приходит в MAX-канал,
есть staging, мониторинг и rollback.

---

# 3. Порядок работ и зависимости

1. **F1 + F7** — разметка, `action="/api/feedback"`, CSS.
2. **F2 + F4** — режимы, `showFormError`, `updateDateMins`.
3. **F3 + F5 + F6** — отправка, валидация, доступность.
4. **B1 + B2** — каркас, конфиг MAX, CA.
5. **B3 + B4 + B5 + B6** — HTTP, валидация, текст события, MAX-клиент.
6. **B8** — `npm test`.
7. **F9 + F10** — фронтенд-тесты и скриншоты.
8. **F8** — документация и версии кэша.
9. **F11** — privacy/consent под MAX; обязательный gate перед cutover.
10. **B9** — staging, cutover, MAX-канал, удаление PHP.
11. **B7** — уже включён в B3; отдельного решения не требует.

Зависимости:

- `F3` и `B3` используют контракт 0.2/0.3.
- `F3` требует `showFormError` из F4.
- `F2` объявляет `updateDateMins`; F5 использует.
- `F9` требует `F1–F5`; `B8` требует `B1–B6`.
- `F10` требует `F1`, `F2`, `F7`.
- `B9` требует зелёных `B8`, staging-канала, `max:check` и F11.
- `F11` требует подтверждения владельца по формулировкам.

---

# 4. Definition of Done

## 4.1. Функционально

- В событии booking нет полей event/certificate; в event нет
  booking/certificate; в certificate нет booking/event.
- Нет значений по умолчанию `people=2`, `guests=6`, `format=Детский день
  рождения` в чужих режимах.
- После успеха форма пустая; согласие снято.
- Ошибки `422`/`503` показывают сообщение сервера; `field` фокусирует поле.
- Зависший запрос завершается за 25 с, кнопка снова активна.
- Телефон нормализуется; даты не в прошлом; `format` не отправляется случайно.
- `maxlength` и серверные лимиты совпадают; сервер не обрезает молча.
- Событие приходит в канал MAX; при `401/403/404/429/5xx` клиент получает
  `503`, а не ложный успех.
- `/api/feedback` — единственный путь заявки; `send.php` не используется после
  cutover.
- SMTP/SPF/DKIM/DMARC в проекте отсутствуют.
- `privacy.html`/`consent.html` описывают передачу через MAX, без описания
  почтовой доставки/`send.php`; контактный email и email как поле данных
  остаются.
- Rate limit 20/10 мин включён; 21-й запрос → `429`.
- `max:send-test` приходит в канал; `max:check` подтверждает админку бота.

## 4.2. Технически

- `npm ci` — без ошибок.
- `npm test` — зелёный.
- `node --check server/*.js` — без ошибок.
- `node tools/tests/test-form.mjs` — зелёный (Node 22+).
- `test-lock`, `test-nojs`, `test-adapted`, `test-catalog`,
  `test-mobile-menu` — зелёные.
- `css-matrix` baseline/compare; отличия только в форме.
- `screenshots.mjs` + `screenshots-form.mjs`.
- Нет ошибок в консоли; нет горизонтального скролла 390/768/1280/1920.
- Версии `styles.css`/`main.js` подняты.
- Статика и API через один Node; `/docs`, `/tools`, `.env`, `send.php`,
  `mail-settings.php` → 404.
- `NODE_EXTRA_CA_CERTS` задан, `max:check` проходит TLS и админку канала.
- `TZ=UTC npm test` — зелёный (даты не зависят от TZ).
- `npm audit` проверен.

## 4.3. Ручная проверка

- Все три режима с клавиатуры: Tab/Shift+Tab, Escape, Enter.
- Скринридер: заголовок, ошибка, успех.
- 390 px: поля не обрезаны, кнопка видна, `format` открывается.
- Staging: три режима → события в тестовый канал.
- Production: три режима → события в канал руководителя.
- Проверить, что бот админ канала, канал приватный.
- Проверить `max:check`, `max:send-test`, `queueDepth` и rate limit.
- Проверить `privacy.html`/`consent.html`: нет `send.php`/почты, MAX указан.
- Проверить rollback Node и аварийный PHP (`503`, не доставка).

---

# 5. Риски и решения владельца

1. **Хостинг.** Нужен Node.js 20+ и процесс под systemd/PM2 + reverse proxy.
   Shared-хостинг REG.RU без Node не подойдёт. Browser/CDP-тесты требуют
   Node 22+, сервер — 20+.
2. **MAX-бот.** Владелец регистрирует бота, получает `MAX_BOT_TOKEN`, создаёт
   канал и добавляет бота администратором. Без этого API отвечает `503`.
3. **MAX_CHAT_ID.** API не даёт список чатов; ID получается через
   `bot_added` (long polling/webhook) и хранится в env. Ошибка ID → `404`.
4. **Сертификат Минцифры.** Без `NODE_EXTRA_CA_CERTS` Node не доверяет
   `platform-api2.max.ru`; нельзя отключать проверку TLS.
5. **Лимит 2 сообщения/сек.** Очередь с 600 мс, дедлайн ожидания 10 с; при
   переполнении/дедлайне — `503`. Blue/green дренирует старый процесс, иначе
   два процесса могут превысить лимит.
6. **Приватность.** В канал уходят имя, телефон, email, комментарий. Канал
   должен быть приватным; политика/согласие должны упоминать передачу через
   MAX. Не логировать PII.
7. **Дубли и потеря очереди.** Автоматического retry нет; при сетевой ошибке
   пользователь может повторить, возможен дубль события. Очередь живёт в памяти
   процесса: при рестарте/падении ожидающие события теряются. Если это критично —
   отдельное хранилище/idempotency-ключ (вне scope).
8. **Статика.** Node заменяет Apache: MIME, кэш, 404, deny-list `docs/`,
   `tools/`, `server/`, `.env`, `send.php`, `mail-settings.php`.
9. **Зависимости.** `sirv` фиксируется lockfile; `npm audit`.
10. **Reverse proxy.** TLS, gzip/brotli, `Host`, `X-Forwarded-*`,
    `client_max_body_size`; иначе Origin/large body.
11. **Диапазоны/форматы.** `people` 1–50, `guests` 2–100, `sum` 500–100000,
    пять форматов, два способа связи; менять синхронно в HTML/B4/B8.
12. **Лимит по IP.** Включён по умолчанию (20/10 мин). При ложных
    срабатываниях за NAT поднять `RATE_LIMIT_MAX`, но не отключать без решения
    владельца.
13. **Rollback.** PHP-файлы удалять только после успешного smoke; PHP-rollback
    не восстанавливает доставку из-за заглушки.

---

# 6. История ревью

1. Первичный PHP-план прошёл ревью (7 блокеров, 26 замечаний).
2. Затем владелец выбрал Node.js; Node/SMTP-версия прошла отдельное ревью
   (4 блокера, 20 majors), все замечания исправлены.
3. После смены тактики на MAX Bot API план переписан: SMTP/SPF/DKIM/DMARC
   заменены на MAX Bot API, добавлены CA Минцифры, очередь 2 msg/s, получение
   `chat_id`, staging-канал и privacy-требования.
4. MAX-версия прошла отдельное независимое ревью. Найдено 9 блокеров и
   11 majors; исправлено:
   - очередь: `MAX_QUEUE_WAIT_MS` 10 с + request 10 с, `queue_timeout`,
     `queueDepth`, drain без потери событий;
   - blue-green: `SIGUSR2` старому цвету **до** переключения upstream,
     ожидание `activeRequests:0`/`queueDepth:0`, 503 на время drain, 25 с
     таймаут, счётчик только `/api/feedback`;
   - `max:send-test`, `max:check --chat-id`, проверка `is_admin`/`write`;
   - `chat_id`/`marker` int64 через regex, fallback при уже добавленном боте,
     `GET /subscriptions`;
   - точный каталог `422`-сообщений, единый текст `503` для nginx 502/504;
   - `SITE_ORIGIN.origin`, trailing slash, token/chat-id валидация;
   - rate limit 20/10 мин включён по умолчанию, `TRUST_PROXY`;
   - F11 privacy/consent и gate перед cutover;
   - `release.sh` из `git archive`, артефакт и drain;
   - тесты: MAX 200 `success:false`, 400/4xx/5xx, abort/timeout, queue,
     `/deploy`, encoded paths, `.well-known`, rate limit, TZ=UTC.
5. Финальный проход ревьюера: **блокеров и majors не осталось**.
