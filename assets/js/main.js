const workshops = window.WORKSHOPS || [];
// Адаптивные картинки из assets/img/* (генерит tools/build-adapted-images.py).
// Если пути нет в карте IMG_VARIANTS — отдаём исходник: деградация до «как было», а не битая картинка.
const IMG_SIZES_DETAIL = "(min-width:701px) 820px, calc(100vw - 40px)";
function adaptedPicture(src, alt, sizes, eager){
 const v=(window.IMG_VARIANTS||{})[src];
 if(!v) return `<img src="${src}" alt="${alt}"${eager?'':' loading="lazy"'} decoding="async">`;
 const ss=(arr)=>v.widths.map((w,i)=>`${arr[i]} ${w}w`).join(', ');
 const load = eager ? '' : ' loading="lazy"';
 return `<picture><source type="image/avif" srcset="${ss(v.avif)}" sizes="${sizes}">`+
  `<img src="${v.webp[0]}" alt="${alt}" srcset="${ss(v.webp)}" sizes="${sizes}" width="${v.ratio[0]}" height="${v.ratio[1]}"${load} decoding="async"></picture>`;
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
const CONTACT_EMAIL = 'E-mail';
const phoneText = document.querySelector('.contact-phone')?.textContent.trim() || '+7 (908) 540-38-88';
let submitId = 0;
// Та же таймзона, что и на сервере: иначе клиентский min разъедется с 422.
function updateDateMins() {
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
function clearFormError() {
  formError.hidden = true;
  formError.textContent = '';
  form.querySelectorAll('[aria-invalid]').forEach(el => el.removeAttribute('aria-invalid'));
  form.querySelectorAll('[aria-describedby="formError"]').forEach(el => el.removeAttribute('aria-describedby'));
}
function openForm(type, workshop = '') {
  const mode = Object.hasOwn(FORM_MODES, type) ? type : 'booking';
  submitId += 1;
  document.body.classList.add('lock');
  if (!modal.open) modal.showModal();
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
  updateDateMins();
}
function showFormError(message, field) {
  clearFormError();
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
function closeModal(){if(modal.open)modal.close()}
const detail=document.getElementById('detailModal');
function openDetail(i){const w=workshops[i];if(!w)return;document.body.classList.add('lock');if(!detail.open)detail.showModal();focusDialog(detail);document.getElementById('detailTitle').textContent=w.title;document.getElementById('detailMeta').innerHTML=`${w.age} &nbsp;·&nbsp; ${w.duration} &nbsp;·&nbsp; <strong>${w.price.toLocaleString('ru-RU')} ₽</strong>`;document.getElementById('detailShort').textContent=w.description;document.getElementById('detailSteps').replaceChildren(...w.steps.map(x=>{const li=document.createElement('li');li.textContent=x;return li}));document.getElementById('detailResult').textContent=w.result;document.getElementById('detailVisual').innerHTML=adaptedPicture(w.image,w.title,IMG_SIZES_DETAIL,true);document.getElementById('detailBook').onclick=()=>{closeDetail();openForm('booking',w.title)}}
function closeDetail(){if(detail.open)detail.close()}
// Esc и showModal закрывают диалог сами, минуя наши функции. Блокировку прокрутки
// пересчитываем по факту «открыт ли хоть один диалог», иначе переход
// «описание -> запись» снимал бы lock, когда вторая модалка уже открыта.
// Меню — выпадающее, а не модальное: body.lock ломает sticky-шапку на мобильных,
// поэтому блокировка считается только по диалогам и лайтбоксу.
function syncScrollLock(){const lightbox=document.getElementById('guestLightbox');document.body.classList.toggle('lock',modal.open||detail.open||!!lightbox?.open)}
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
// Отправка заявок. Успех показывается только после ответа сервиса.
form.addEventListener('submit', async e=>{
 e.preventDefault();
 clearFormError();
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
 form.setAttribute('aria-busy','true');
 submit.disabled=true;submit.textContent='Отправляем…';
 let result={};
 const controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),25000);
 try{
  const response=await fetch(form.action,{method:'POST',body:JSON.stringify(payload),headers:{'Content-Type':'application/json','Accept':'application/json'},signal:controller.signal});
  try{result=await response.json();}catch(_){}
  if(!result||typeof result!=='object')result={};
  if(!response.ok||result.success!==true)throw new Error('Сервис не подтвердил отправку');
  if(id!==submitId)return;
  form.reset();
  form.elements.formType.value='';
  form.elements.workshop.value='';
  syncContactFields();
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
 if(e.target.getAttribute('aria-describedby')==='formError')e.target.removeAttribute('aria-describedby');
 formError.hidden=true;
}
form.addEventListener('input',clearFieldError);
form.addEventListener('change',clearFieldError);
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
  if(el.getAttribute('aria-describedby')==='formError')el.removeAttribute('aria-describedby');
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

// Полноэкранный просмотр фотографий гостей.
(() => {
 const gallery = document.querySelector('.guest-gallery');
 const lightbox = document.getElementById('guestLightbox');
 if (!gallery || !lightbox || typeof lightbox.showModal !== 'function') return;
 const photos = [...gallery.querySelectorAll('.guest-photo')];
 const largeImage = document.getElementById('guestLightboxImage');
 const caption = document.getElementById('guestLightboxCaption');
 const counter = document.getElementById('guestLightboxCounter');
 let selected = 0;
 let lastTrigger = null;
 function show(index) {
  selected = (index + photos.length) % photos.length;
  const button = photos[selected];
  const img = button.querySelector('img');
  // Полноэкранный кадр: сразу ставим уже декодированную картинку сетки (box корректный,
  // сдвига нет), затем подменяем на full-вариант, когда он готов. Соотношение сторон у
  // mini и full одинаковое, поэтому подмена не двигает layout.
  // CSS задаёт width/height:auto, поэтому атрибуты width/height тут не работают как
  // резерв размера — их перебивает presentational hint.
  largeImage.src = img.currentSrc || img.src;
  const full = img.dataset.full;
  if (full) {
    largeImage.dataset.pending = full;
    const pre = new Image();
    pre.onload = () => { if (largeImage.dataset.pending === full) largeImage.src = full; };
    pre.src = full;
  } else {
    delete largeImage.dataset.pending;
  }
  largeImage.alt = img.alt;
  caption.textContent = button.querySelector('.guest-photo-caption').textContent;
  counter.textContent = String(selected + 1).padStart(2, '0') + ' / ' + String(photos.length).padStart(2, '0');
 }
 gallery.addEventListener('click', e => {
  const button = e.target.closest('.guest-photo');
  if (!button) return;
  lastTrigger = button;
  show(Number(button.dataset.guestIndex));
  lightbox.showModal();
  syncScrollLock();
  document.getElementById('guestLightboxClose').focus();
 });
 document.getElementById('guestPrev').addEventListener('click', () => show(selected - 1));
 document.getElementById('guestNext').addEventListener('click', () => show(selected + 1));
 document.getElementById('guestLightboxClose').addEventListener('click', () => lightbox.close());
 lightbox.addEventListener('click', e => { if (e.target === lightbox) lightbox.close(); });
 lightbox.addEventListener('keydown', e => {
  if (e.key === 'ArrowLeft') { e.preventDefault(); show(selected - 1); }
  if (e.key === 'ArrowRight') { e.preventDefault(); show(selected + 1); }
 });
 lightbox.addEventListener('close', () => { syncScrollLock(); if (lastTrigger) lastTrigger.focus(); });
})();
