const workshops = Array.isArray(window.WORKSHOPS) ? window.WORKSHOPS : [];
const catalogCardCount = document.querySelectorAll('#cards .work-card').length;
const catalogReady = catalogCardCount > 0 && workshops.length >= catalogCardCount;
if (!catalogReady) {
 document.documentElement.classList.add('catalog-unavailable');
 const grid = document.getElementById('cards');
 if (grid) {
  const note = document.createElement('p');
  note.className = 'work-empty catalog-unavailable-note';
  note.setAttribute('role', 'status');
  note.textContent = 'Описание и запись временно недоступны. Попробуйте обновить страницу.';
  grid.after(note);
 }
}
// Адаптивные картинки из assets/img/* (генерит tools/build-adapted-images.py).
// Если пути нет в карте IMG_VARIANTS — отдаём исходник: деградация до «как было», а не битая картинка.
const IMG_SIZES_DETAIL = "(min-width:701px) 820px, calc(100vw - 40px)";
function escapeAttr(value){
 return String(value).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}
function adaptedPicture(src, alt, sizes, eager){
 const v=(window.IMG_VARIANTS||{})[src];
 const load = eager ? '' : ' loading="lazy"';
 if(!v) return `<img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}"${load} decoding="async">`;
 const ss=(arr)=>v.widths.map((w,i)=>`${escapeAttr(arr[i])} ${w}w`).join(', ');
 const sizesAttr=escapeAttr(sizes);
 return `<picture><source type="image/avif" srcset="${ss(v.avif)}" sizes="${sizesAttr}">`+
  `<img src="${escapeAttr(v.webp[0])}" alt="${escapeAttr(alt)}" srcset="${ss(v.webp)}" sizes="${sizesAttr}" width="${escapeAttr(v.ratio[0])}" height="${escapeAttr(v.ratio[1])}"${load} decoding="async"></picture>`;
}
const modal=document.getElementById('modal'), form=document.getElementById('modalForm');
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
const bookingDateInput = document.getElementById('bookingDateInput');
const bookingTime = document.getElementById('bookingTime');
const bookingDate = document.getElementById('bookingDate');
const bookingDateWrap = bookingDateInput?.closest('.date-input-wrap');
const CONTACT_EMAIL = 'E-mail';
const phoneText = document.querySelector('.contact-phone')?.textContent.trim() || '+7 (908) 540-38-88';
let submitId = 0;
// Idempotency-Key на попытку отправки: повтор после сбоя переиспользует ключ,
// поэтому сервер не создаст вторую заявку. После успеха ключ сбрасывается.
// Без JS (обычный POST формы) ключ генерирует сервер.
let requestKey = '';
function newRequestKey() {
  try {
    if (globalThis.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map(x => x.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  } catch (_) {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
}
// Та же таймзона, что и на сервере: иначе клиентский min разъедется с 422.
function nowInSaratov() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Saratov', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const get = type => parts.find(p => p.type === type)?.value || '00';
  return {
    ymd: `${get('year')}-${get('month')}-${get('day')}`,
    hm: `${get('hour')}:${get('minute')}`,
  };
}
function toggleDatePlaceholder() {
  if (!bookingDateWrap || !bookingDateInput) return;
  bookingDateWrap.classList.toggle('has-value', bookingDateInput.value !== '');
}
function syncBookingDate() {
  if (!bookingDateInput || !bookingTime || !bookingDate) return;
  bookingDate.value = bookingDateInput.value && bookingTime.value
    ? `${bookingDateInput.value}T${bookingTime.value}`
    : '';
  toggleDatePlaceholder();
}
// Единый валидатор пары: снимает старые ошибки с обоих контролов и заново
// проверяет полноту, min и «сегодня + уже прошедший слот». Возвращает false,
// если сообщение выставлено.
function validateBookingDateTime({ report = false } = {}) {
  if (!bookingDateInput || !bookingTime || !bookingDate) return true;
  bookingDateInput.setCustomValidity('');
  bookingTime.setCustomValidity('');
  const date = bookingDateInput.value;
  const time = bookingTime.value;
  let target = null;
  let message = '';
  if (date || time) {
    if (!date) {
      target = bookingTime;
      message = 'Укажите дату.';
    } else if (!time) {
      target = bookingTime;
      message = 'Укажите время.';
    } else if (bookingDateInput.min && date < bookingDateInput.min) {
      target = bookingDateInput;
      message = 'Дата и время не могут быть в прошлом.';
    } else {
      const now = nowInSaratov();
      if (`${date}T${time}` < `${now.ymd}T${now.hm}`) {
        target = bookingTime;
        message = 'Дата и время не могут быть в прошлом.';
      }
    }
  }
  if (!target) return true;
  target.setCustomValidity(message);
  if (report) {
    target.reportValidity();
    target.focus();
  }
  return false;
}
function ensurePeopleMin() {
  const people = form.elements.people;
  if (!people) return;
  if (people.value === '' || Number(people.value) < 1) people.value = '1';
  people.setCustomValidity('');
}
function updateDateMins() {
  const { ymd } = nowInSaratov();
  if (bookingDateInput) bookingDateInput.min = ymd;
  const eventDate = document.querySelector('[name="eventDate"]');
  if (eventDate) eventDate.min = ymd;
  validateBookingDateTime();
}
// aria-describedby может содержать несколько токенов (подсказка поля + ошибка),
// поэтому ошибку добавляем и убираем точечно, не затирая остальные значения.
function addDescribedBy(el, token) {
  const ids = new Set((el.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean));
  ids.add(token);
  el.setAttribute('aria-describedby', [...ids].join(' '));
}
function removeDescribedBy(el, token) {
  const ids = (el.getAttribute('aria-describedby') || '').split(/\s+/).filter(id => id && id !== token);
  if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
  else el.removeAttribute('aria-describedby');
}
function clearFormError() {
  formError.hidden = true;
  formError.textContent = '';
  form.querySelectorAll('[aria-invalid]').forEach(el => el.removeAttribute('aria-invalid'));
  form.querySelectorAll('[aria-describedby]').forEach(el => removeDescribedBy(el, 'formError'));
}
function openForm(type, workshop = '') {
  const mode = Object.hasOwn(FORM_MODES, type) ? type : 'booking';
  submitId += 1;
  if (!modal.open) modal.showModal();
  syncScrollLock();
  focusDialog(modal);
  document.getElementById('formType').value = mode;
  if (mode === 'booking') {
    document.getElementById('workshopInput').value = workshop || '';
    document.getElementById('workshopTitle').textContent = workshop || 'Помогите выбрать мастер-класс';
  }
  Object.entries(MODE_FIELDSETS).forEach(([name, fieldset]) => {
    fieldset.disabled = name !== mode;
    fieldset.hidden = name !== mode;
  });
  syncContactFields();
  ensurePeopleMin();
  document.getElementById('modalKicker').textContent = FORM_MODES[mode].kicker;
  document.getElementById('modalTitle').textContent = FORM_MODES[mode].title;
  document.getElementById('modalDesc').textContent = FORM_MODES[mode].desc;
  form.classList.remove('hidden');
  document.getElementById('success').classList.add('hidden');
  clearFormError();
  const submit = document.getElementById('submitRequest');
  submit.disabled = false;
  submit.textContent = 'Отправить заявку';
  form.removeAttribute('aria-busy');
  submit.removeAttribute('aria-busy');
  form.elements.phone.setCustomValidity('');
  syncBookingDate();
  updateDateMins();
}
function showFormError(message, field) {
  clearFormError();
  formError.textContent = message;
  formError.hidden = false;
  // date живёт в скрытом input, фокус и aria ставим на видимое поле даты.
  const FIELD_TARGETS = { date: bookingDateInput };
  const el = field ? (FIELD_TARGETS[field] || form.elements.namedItem(field)) : null;
  const usable = el && typeof el.focus === 'function' && el.type !== 'hidden' &&
    !el.disabled && !el.closest('fieldset[disabled]');
  if (usable) {
    el.setAttribute('aria-invalid', 'true');
    addDescribedBy(el, 'formError');
    el.focus();
    el.scrollIntoView({ block: 'center' });
    return;
  }
  // Скрытые/выключенные поля (например, formType) не могут принять фокус.
  formError.focus();
}
function closeModal(){if(modal.open)modal.close();syncScrollLock()}
const detail=document.getElementById('detailModal');
function setDetailMeta(w){
 const meta=document.getElementById('detailMeta');
 meta.textContent=`${w.age} · ${w.duration} · `;
 const price=document.createElement('strong');
 const from=w.price.toLocaleString('ru-RU');
 const to=w.price_max ? '–'+w.price_max.toLocaleString('ru-RU') : '';
 price.textContent=`${from}${to} ₽`;
 meta.append(price);
}
function openDetail(i){const w=workshops[i];if(!w)return;if(!detail.open)detail.showModal();syncScrollLock();focusDialog(detail);document.getElementById('detailTitle').textContent=w.title;setDetailMeta(w);document.getElementById('detailShort').textContent=w.description;document.getElementById('detailSteps').replaceChildren(...w.steps.map(x=>{const li=document.createElement('li');li.textContent=x;return li}));document.getElementById('detailResult').textContent=w.result;document.getElementById('detailVisual').innerHTML=adaptedPicture(w.image,w.title,IMG_SIZES_DETAIL,true);document.getElementById('detailBook').onclick=()=>{closeDetail();openForm('booking',w.title)}}
function closeDetail(){if(detail.open)detail.close();syncScrollLock()}
// Esc и showModal закрывают диалог сами, минуя наши функции. Блокировку прокрутки
// пересчитываем по факту «открыт ли хоть один диалог», иначе переход
// «описание -> запись» снимал бы lock, когда вторая модалка уже открыта.
// Меню — выпадающее, а не модальное: блокировка считается только по диалогам.
// html — скролл-контейнер окна (html{overflow-y:scroll}), поэтому body.lock
// недостаточно: блокируем сам html и компенсируем исчезающий скроллбар.
let scrollLocked = false;
function syncScrollLock(){
 const locked = modal.open || detail.open;
 if (locked && !scrollLocked) {
  const width = Math.max(0, window.innerWidth - document.documentElement.clientWidth);
  document.documentElement.style.setProperty('--scrollbar-compensation', `${width}px`);
 }
 document.documentElement.classList.toggle('lock', locked);
 document.body.classList.toggle('lock', locked);
 scrollLocked = locked;
}
// Браузер при showModal() ставит фокус на первый скроллируемый внутренний блок
// (.modal-card), из-за чего скринридер не объявляет заголовок диалога.
function focusDialog(d){(d.querySelector('[autofocus]')||d).focus({preventScroll:true})}
[modal,detail].forEach(d=>d.addEventListener('close',syncScrollLock));
document.addEventListener('click',e=>{
 if(mobile.classList.contains('open')&&!mobile.contains(e.target)&&!burger.contains(e.target))setMenu(false,true);
 if(e.target.matches('[data-form]'))openForm(e.target.dataset.form);
 if(e.target.matches('[data-close]'))closeModal();
 if(e.target.matches('.book')){const w=workshops[+e.target.dataset.i];if(w)openForm('booking',w.title);}
 if(e.target.matches('.detail'))openDetail(+e.target.dataset.i);
 if(e.target.matches('[data-detail-close]'))closeDetail();
});
// Фильтр каталога. Панель скрыта CSS до filters-ready, поэтому при любой
// ошибке остаётся серверное состояние: все карточки видимы, панель скрыта.
try{
 const workFilters=document.getElementById('workFilters');
 const workCards=[...document.querySelectorAll('#cards .work-card')];
 const workEmpty=document.getElementById('workEmpty');
 const workStatus=document.getElementById('workFilterStatus');
 if(!workFilters||!workEmpty||!workStatus)throw new Error('нет разметки фильтра');
 const workButtons=[...workFilters.querySelectorAll('.work-filter')];
 const workKeys=new Set(workButtons.map(b=>b.dataset.filter));
 const applyWorkFilter=(key,announce=false)=>{
  const active=workKeys.has(key)?key:'all';
  workButtons.forEach(b=>b.setAttribute('aria-pressed',b.dataset.filter===active?'true':'false'));
  let visible=0;
  workCards.forEach(card=>{
   const show=active==='all'||(card.dataset.tags||'').split(/\s+/).includes(active);
   card.hidden=!show;
   if(show)visible++;
  });
  workEmpty.hidden=visible>0;
  workStatus.textContent=announce?(visible?`Показано мастер-классов: ${visible}`:'Мастер-классы с этим тегом не найдены'):'';
 };
 workFilters.addEventListener('click',e=>{
  const button=e.target.closest?.('.work-filter');
  if(button&&workFilters.contains(button))applyWorkFilter(button.dataset.filter,true);
 });
 applyWorkFilter(workFilters.dataset.defaultFilter);
 workFilters.hidden=false;
 document.documentElement.classList.add('filters-ready');
}catch(err){
 document.documentElement.classList.remove('filters-ready');
 const panel=document.getElementById('workFilters');
 if(panel)panel.hidden=true;
 const empty=document.getElementById('workEmpty');
 if(empty)empty.hidden=true;
 document.querySelectorAll('#cards .work-card[hidden]').forEach(card=>{card.hidden=false});
 document.querySelectorAll('.work-filter').forEach(b=>b.setAttribute('aria-pressed','false'));
 console.error('filter init failed',err);
}
// Отправка заявок. Успех показывается только после ответа сервиса.
form.addEventListener('submit', async e=>{
 e.preventDefault();
 clearFormError();
 updateDateMins();
 if(!validateBookingDateTime({report:true})) return;
 syncBookingDate();
 const phone=form.elements.phone;
 if(form.elements.contact.value!==CONTACT_EMAIL){
  const digits=phone.value.replace(/\D/g,'');
  if(digits.length<10||digits.length>15){
   phone.setCustomValidity('Укажите корректный номер телефона.');
   phone.reportValidity();
   phone.focus();
   return;
  }
 }
 phone.setCustomValidity('');
 const id=++submitId;
 const submit=document.getElementById('submitRequest'), success=document.getElementById('success');
 const payload=Object.fromEntries(new FormData(form).entries());
 if(!requestKey)requestKey=newRequestKey();
 form.setAttribute('aria-busy','true');
 submit.disabled=true;submit.textContent='Отправляем…';
 let result={};
 const controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),25000);
 try{
  const response=await fetch(form.action,{method:'POST',body:JSON.stringify(payload),headers:{'Content-Type':'application/json','Accept':'application/json','Idempotency-Key':requestKey},signal:controller.signal});
  try{result=await response.json();}catch(_){}
  if(!result||typeof result!=='object')result={};
  if(!response.ok||result.success!==true)throw new Error('Сервис не подтвердил отправку');
  if(id!==submitId)return;
  requestKey='';
  form.reset();
  form.elements.formType.value='';
  form.elements.workshop.value='';
  syncContactFields();
  ensurePeopleMin();
  syncBookingDate();
  updateDateMins();
  submit.disabled=false;
  form.classList.add('hidden');
  success.classList.remove('hidden');
  success.focus();
 }catch(err){
  if(id!==submitId)return;
  const serverMessage=typeof result.message==='string'&&result.message.trim()?result.message:'';
  const timeout=err?.name==='AbortError'||controller.signal.aborted;
  const message=timeout?`Сервер не ответил вовремя. Попробуйте ещё раз или позвоните: ${phoneText}.`:serverMessage||`Заявка не отправлена. Проверьте подключение и попробуйте ещё раз. Если ошибка повторится, позвоните: ${phoneText}.`;
  submit.disabled=false;
  submit.innerHTML='Повторить отправку <b aria-hidden="true">↻</b>';
  showFormError(message,typeof result.field==='string'?result.field:'');
 }finally{
  clearTimeout(timer);
  if(id===submitId)form.removeAttribute('aria-busy');
 }
});

const burger=document.getElementById('burger'),mobile=document.getElementById('mobileMenu');
function setMenu(open,returnFocus=false){mobile.classList.toggle('open',open);burger.setAttribute('aria-expanded',open?'true':'false');syncScrollLock();if(!open&&returnFocus)burger.focus()}
burger.addEventListener('click',()=>setMenu(!mobile.classList.contains('open')));
document.querySelectorAll('.mobile-menu a').forEach(a=>a.addEventListener('click',()=>setMenu(false)));
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&mobile.classList.contains('open')){e.preventDefault();setMenu(false,true)}});
window.addEventListener('scroll',()=>{const h=document.documentElement.scrollHeight-window.innerHeight;document.getElementById('progress').style.width=(h?window.scrollY/h*100:0)+'%'});
document.documentElement.classList.add('js');
const lateReveal=document.documentElement.classList.contains('reveal-fallback');
try{
 if(lateReveal){document.querySelectorAll('.reveal').forEach(el=>el.classList.add('visible'));}
 else{
  const observer=new IntersectionObserver(entries=>entries.forEach(e=>{if(e.isIntersecting){e.target.classList.add('visible');observer.unobserve(e.target)}}),{threshold:.12});
  document.querySelectorAll('.reveal').forEach(el=>observer.observe(el));
 }
 window.__uyutReady=true;
 document.documentElement.classList.remove('reveal-fallback');
}catch(err){
 document.documentElement.classList.remove('js');
 console.error('reveal init failed',err);
}finally{
 clearTimeout(window.__revealFallback);
}
form.addEventListener('invalid',e=>{if(e.target.matches('input,select,textarea'))e.target.setAttribute('aria-invalid','true')},true);
function clearFieldError(e){
 if(!e.target.matches('input,select,textarea'))return;
 if(e.target===form.elements.phone)e.target.setCustomValidity('');
 e.target.removeAttribute('aria-invalid');
 removeDescribedBy(e.target,'formError');
 formError.hidden=true;
}
form.addEventListener('input',clearFieldError);
form.addEventListener('change',clearFieldError);
function syncDateFields(){syncBookingDate();validateBookingDateTime()}
[bookingDateInput,bookingTime].forEach(el=>{
 if(!el)return;
 el.addEventListener('input',syncDateFields);
 el.addEventListener('change',syncDateFields);
});
// Нативный date при частичном ручном вводе может дать badInput с сообщением
// на языке браузера; заменяем его на русское, не трогая rangeUnderflow.
bookingDateInput?.addEventListener('invalid',()=>{
 if(bookingDateInput.validity.badInput)bookingDateInput.setCustomValidity('Укажите корректную дату и время.');
});
// Live-маска телефона +7(XXX)XXX-XX-XX (решение владельца: строгая RU).
// Литералы появляются только вместе с цифрами следующей группы, поэтому
// Backspace не застревает на скобках/дефисах. Ведущие 7/8 — код страны,
// национальных цифр максимум 10; каретка сохраняется по числу цифр до неё.
const phone=form.elements.phone;
const email=form.elements.email;
const contact=form.elements.contact;
const phoneField=document.getElementById('phoneField');
const emailField=document.getElementById('emailField');
// Один канал связи на заявку: невыбранное поле выключено и не попадает в FormData.
function syncContactFields(){
 const byEmail=contact.value===CONTACT_EMAIL;
 phoneField.hidden=byEmail;
 phone.disabled=byEmail;
 emailField.hidden=!byEmail;
 email.disabled=!byEmail;
 if(byEmail)phone.setCustomValidity('');
 [phone,email].forEach(el=>{
  if(!el.disabled)return;
  el.removeAttribute('aria-invalid');
  removeDescribedBy(el,'formError');
 });
}
contact.addEventListener('change',syncContactFields);
syncContactFields();
function formatPhone(d){
 let out='+7';
 if(d.length>0)out+='('+d.slice(0,3);
 if(d.length>3)out+=')'+d.slice(3,6);
 if(d.length>6)out+='-'+d.slice(6,8);
 if(d.length>8)out+='-'+d.slice(8,10);
 return out;
}
function maskPhone(){
 const raw=phone.value, caret=phone.selectionStart??raw.length;
 let digits=raw.replace(/\D/g,'');
 let country=0;
 if(/^7/.test(digits)){digits=digits.slice(1);country++;}
 if(digits.length>10&&/^8/.test(digits)){digits=digits.slice(1);country++;}
 digits=digits.slice(0,10);
 const before=Math.max(0,(raw.slice(0,caret).match(/\d/g)||[]).length-country);
 phone.value=formatPhone(digits);
 const target=Math.min(before,digits.length);
 let pos=2,seen=0;
 while(pos<phone.value.length&&seen<target){if(/\d/.test(phone.value[pos]))seen++;pos++;}
 phone.setSelectionRange(pos,pos);
}
phone.addEventListener('input',maskPhone);
phone.addEventListener('blur',maskPhone);
phone.addEventListener('focus',()=>{if(!phone.value){phone.value='+7(';phone.setSelectionRange(3,3);}});
