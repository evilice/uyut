// Проверки формы заявки: payload, режимы, ветки ответа, ошибки и фокус.
// Контракт POST /api/feedback: {success, message, field?}; ключа stored нет.
// Даты в фикстурах считаются от текущего дня, иначе тест устареет.
import { withBrowser } from './cdp.mjs';

const fails = [];
const check = (name, ok, detail = '') => {
  const shown = detail && typeof detail === 'object' ? JSON.stringify(detail) : detail;
  if (!ok) fails.push(name + (shown ? ': ' + shown : ''));
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (shown ? ' → ' + shown : ''));
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const raceOk = x => x.during.busy === 'true' && x.during.disabled && x.during.text === 'Отправляем…' &&
  x.afterFirst.busy === 'true' && x.afterFirst.disabled && !x.afterFirst.formHidden &&
  !x.afterFirst.successVisible && x.afterFirst.errorHidden && x.afterFirst.name === 'Новый черновик' &&
  x.final.formHidden && x.final.successVisible;

const scenario = async (evaluate, sleep, stub, label) => {
  await evaluate(`(()=>{
    window.__lastPayload=null;
    window.fetch=async(url,opts)=>{
      window.__lastPayload=JSON.parse(opts.body);
      return (${stub})();
    };
    document.querySelector('[data-form="booking"]').click();
    const f=document.getElementById('modalForm'), e=f.elements;
    e.contact.value='Телефон';
    e.contact.dispatchEvent(new Event('change',{bubbles:true}));
    e.name.value='Тест Тестов';
    e.phone.value='+7 999 000-00-00';
    e.people.value='2';
    const d=new Date(Date.now()+7*864e5), p=n=>String(n).padStart(2,'0');
    e.date.value=\`\${d.getFullYear()}-\${p(d.getMonth()+1)}-\${p(d.getDate())}T12:00\`;
    e.personalDataConsent.checked=true;
    f.requestSubmit();
    return true;
  })()`);
  await sleep(250);
  const s = await evaluate(`(()=>{
    const f=document.getElementById('modalForm'), s=document.getElementById('success');
    return {
      payload: window.__lastPayload,
      successVisible: !s.classList.contains('hidden'),
      h3: s.querySelector('h3').textContent,
      p: s.querySelector('p').textContent,
      icon: s.querySelector('span').textContent,
      formHidden: f.classList.contains('hidden'),
      warning: f.querySelector('.send-error')?.textContent || '',
      warningRole: f.querySelector('.send-error')?.getAttribute('role') || '',
      submit: document.getElementById('submitRequest').textContent.trim(),
      submitDisabled: document.getElementById('submitRequest').disabled,
      name: f.elements.name.value,
      phone: f.elements.phone.value,
      contact: f.elements.contact.value,
      phoneHidden: document.getElementById('phoneField').hidden,
      phoneDisabled: f.elements.phone.disabled,
      emailHidden: document.getElementById('emailField').hidden,
      emailDisabled: f.elements.email.disabled,
      consent: f.elements.personalDataConsent.checked,
      formType: f.elements.formType.value,
    };
  })()`);
  return { ...s, label };
};

const out = await withBrowser(async ({ evaluate, sleep, errors }) => {
  const before = errors.length;
  await evaluate(`window.__waitFor=async(fn,ms=2000)=>{const end=Date.now()+ms;while(!fn()){if(Date.now()>end)throw new Error('waitFor timeout');await new Promise(r=>setTimeout(r,10));}};`);
  const payloads = await evaluate(`(async()=>{
    const d=new Date(Date.now()+7*864e5), p=n=>String(n).padStart(2,'0');
    const ymd=\`\${d.getFullYear()}-\${p(d.getMonth()+1)}-\${p(d.getDate())}\`;
    const fill=(mode,contact='Телефон')=>{
      openForm(mode, mode==='booking'?'Гончарный круг':'');
      const e=document.getElementById('modalForm').elements;
      e.contact.value=contact;
      e.contact.dispatchEvent(new Event('change',{bubbles:true}));
      e.name.value='Анна';
      if(contact==='E-mail')e.email.value='anna@example.org';
      else e.phone.value='+7 908 540-38-88';
      e.comment.value='Хотим впервые';
      e.personalDataConsent.checked=true;
      if(mode==='booking'){e.people.value='2';e.date.value=\`\${ymd}T12:00\`;}
      if(mode==='event'){e.format.value='Корпоратив';e.guests.value='6';e.eventDate.value=ymd;e.place.value='Мастерская';}
      if(mode==='certificate'){e.sum.value='2000';}
    };
    const send=async(mode,contact)=>{
      fill(mode,contact);
      window.__payload=null;
      window.fetch=async(url,opts)=>{
        window.__payload=JSON.parse(opts.body);
        return {ok:true,status:200,json:async()=>({success:true})};
      };
      document.getElementById('modalForm').requestSubmit();
      await window.__waitFor(()=>!document.getElementById('success').classList.contains('hidden'));
      return window.__payload;
    };
    return {booking:await send('booking'),event:await send('event'),certificate:await send('certificate'),email:await send('booking','E-mail')};
  })()`);

  const fields = await evaluate(`(()=>{
    const f=document.getElementById('modalForm');
    f.reset();
    openForm('booking');
    const booking={people:f.elements.people.value,dateMin:f.elements.date.min};
    openForm('event');
    const event={guests:f.elements.guests.value,eventDateMin:f.elements.eventDate.min,format:f.elements.format.value};
    openForm('certificate');
    return {booking,event,sum:f.elements.sum.value,commentMax:f.elements.comment.maxLength};
  })()`);

  const contacts = await evaluate(`(()=>{
    const f=document.getElementById('modalForm'), e=f.elements;
    const pf=document.getElementById('phoneField'), ef=document.getElementById('emailField');
    const state=()=>({
      contact:e.contact.value,
      phoneHidden:pf.hidden,phoneDisabled:e.phone.disabled,phoneRequired:e.phone.required,
      emailHidden:ef.hidden,emailDisabled:e.email.disabled,emailRequired:e.email.required,
    });
    const switchTo=(value)=>{e.contact.value=value;e.contact.dispatchEvent(new Event('change',{bubbles:true}));return state();};
    f.reset();
    openForm('booking');
    const initial=state();
    const email=switchTo('E-mail');
    const telegram=switchTo('Telegram');
    const max=switchTo('MAX');
    return {initial,email,telegram,max};
  })()`);

  const phones = await evaluate(`(()=>{
    openForm('booking');
    const e=document.getElementById('modalForm').elements;
    e.contact.value='Телефон';
    e.contact.dispatchEvent(new Event('change',{bubbles:true}));
    const p=e.phone, cases=[];
    const type=(value)=>{
      p.value=value;
      p.dispatchEvent(new Event('input',{bubbles:true}));
      cases.push({value,after:p.value,caret:p.selectionStart});
    };
    ['9','90','908','9085','90854','908540','9085403','90854038','908540388','9085403888'].forEach(type);
    ['89085403888','79085403888','+7 (908) 540-38-88','9085403888'].forEach(type);
    type('+7(908)540-38-885');
    p.value='+7(908)540-38-88';
    const backs=[];
    for(let i=0;i<12;i++){
      p.value=p.value.slice(0,-1);
      p.dispatchEvent(new Event('input',{bubbles:true}));
      backs.push(p.value);
    }
    p.value='';
    p.dispatchEvent(new Event('focus'));
    const focusPrefill=p.value;
    return {cases,backs,focusPrefill};
  })()`);

  const fieldError = await evaluate(`(async()=>{
    openForm('booking','Гончарный круг');
    const f=document.getElementById('modalForm'), e=f.elements;
    e.contact.value='Телефон';
    e.contact.dispatchEvent(new Event('change',{bubbles:true}));
    e.name.value='Анна';
    e.phone.value='+7 908 540-38-88';
    e.personalDataConsent.checked=true;
    window.fetch=async()=>({ok:false,status:422,json:async()=>({success:false,message:'Укажите корректный номер телефона.',field:'phone'})});
    f.requestSubmit();
    await window.__waitFor(()=>!document.getElementById('formError').hidden);
    const err=document.getElementById('formError');
    const first={
      text:err.textContent,
      role:err.getAttribute('role'),
      focus:document.activeElement?.name||'',
      invalid:e.phone.getAttribute('aria-invalid'),
      described:e.phone.getAttribute('aria-describedby'),
    };
    e.comment.value='изменил другое поле';
    e.comment.dispatchEvent(new Event('input',{bubbles:true}));
    window.fetch=async()=>({ok:false,status:422,json:async()=>({success:false,message:'Укажите имя.',field:'name'})});
    f.requestSubmit();
    await window.__waitFor(()=>err.textContent==='Укажите имя.');
    return {
      first,
      second:{
        text:err.textContent,
        phoneInvalid:e.phone.getAttribute('aria-invalid'),
        phoneDescribed:e.phone.getAttribute('aria-describedby'),
        nameInvalid:e.name.getAttribute('aria-invalid'),
        nameDescribed:e.name.getAttribute('aria-describedby'),
      },
    };
  })()`);

  const race = await evaluate(`(async()=>{
    const run=async(firstKind)=>{
      let first, second;
      window.fetch=()=>new Promise((resolve,reject)=>{
        if(!first)first={resolve,reject};else second={resolve,reject};
      });
      openForm('booking');
      const f=document.getElementById('modalForm'), e=f.elements, submit=document.getElementById('submitRequest');
      e.contact.value='Телефон';
      e.contact.dispatchEvent(new Event('change',{bubbles:true}));
      e.name.value='Старый черновик';
      e.phone.value='+7 908 540-38-88';
      e.personalDataConsent.checked=true;
      f.requestSubmit();
      await window.__waitFor(()=>!!first);
      closeModal();
      openForm('booking');
      e.name.value='Новый черновик';
      f.requestSubmit();
      await window.__waitFor(()=>!!second);
      const during={busy:f.getAttribute('aria-busy'),disabled:submit.disabled,text:submit.textContent.trim()};
      if(firstKind==='success')first.resolve({ok:true,status:200,json:async()=>({success:true})});
      else first.reject(new Error('stale'));
      await new Promise(r=>setTimeout(r,30));
      const afterFirst={
        busy:f.getAttribute('aria-busy'),
        disabled:submit.disabled,
        formHidden:f.classList.contains('hidden'),
        successVisible:!document.getElementById('success').classList.contains('hidden'),
        errorHidden:document.getElementById('formError').hidden,
        name:e.name.value,
      };
      second.resolve({ok:true,status:200,json:async()=>({success:true})});
      await window.__waitFor(()=>f.classList.contains('hidden'));
      return {during,afterFirst,final:{formHidden:f.classList.contains('hidden'),successVisible:!document.getElementById('success').classList.contains('hidden')}};
    };
    return {success:await run('success'),error:await run('error')};
  })()`);

  const timeout = await evaluate(`(async()=>{
    const real=window.setTimeout.bind(window), seen=[];
    window.setTimeout=(fn,ms,...args)=>{seen.push(ms);return real(fn,ms===25000?40:ms,...args);};
    window.fetch=(url,opts)=>new Promise((resolve,reject)=>{
      opts.signal.addEventListener('abort',()=>reject(new DOMException('aborted','AbortError')),{once:true});
    });
    openForm('booking');
    const f=document.getElementById('modalForm'), e=f.elements, submit=document.getElementById('submitRequest');
    e.contact.value='Телефон';
    e.contact.dispatchEvent(new Event('change',{bubbles:true}));
    e.name.value='Анна';
    e.phone.value='+7 908 540-38-88';
    e.personalDataConsent.checked=true;
    f.requestSubmit();
    const during={busy:f.getAttribute('aria-busy'),disabled:submit.disabled,text:submit.textContent.trim()};
    await window.__waitFor(()=>!f.hasAttribute('aria-busy'));
    window.setTimeout=real;
    return {
      timeoutMs:seen.includes(25000),
      during,
      after:{busy:f.hasAttribute('aria-busy'),disabled:submit.disabled,text:submit.textContent.trim(),formHidden:f.classList.contains('hidden'),error:document.getElementById('formError').textContent,errorHidden:document.getElementById('formError').hidden},
    };
  })()`);

  const ok = await scenario(evaluate, sleep,
    `async () => ({ok:true, status:200, json: async () => ({success:true, message:'Заявка передана оператору.'})})`,
    'успех');
  const bad = await scenario(evaluate, sleep,
    `async () => ({ok:false, status:503, json: async () => ({success:false, message:'Не удалось отправить'})})`,
    '503');
  const offline = await scenario(evaluate, sleep,
    `async () => { throw new TypeError('Failed to fetch'); }`,
    'сеть недоступна');
  const stored = await scenario(evaluate, sleep,
    `async () => ({ok:true, status:200, json: async () => ({success:true, stored:true})})`,
    'лишний stored');
  return { payloads, fields, contacts, phones, fieldError, race, timeout, ok, bad, offline, stored, newErrors: errors.slice(before) };
});

const bookingKeys = ['formType','_honey','name','phone','contact','workshop','people','date','comment','personalDataConsent'].sort();
const eventKeys = ['formType','_honey','name','phone','contact','format','guests','eventDate','place','comment','personalDataConsent'].sort();
const certKeys = ['formType','_honey','name','phone','contact','sum','comment','personalDataConsent'].sort();
const emailBookingKeys = ['formType','_honey','name','email','contact','workshop','people','date','comment','personalDataConsent'].sort();

check('payload booking: ровно поля контракта', same(Object.keys(out.payloads.booking).sort(), bookingKeys), Object.keys(out.payloads.booking).sort());
check('payload event: без полей booking/certificate', same(Object.keys(out.payloads.event).sort(), eventKeys), Object.keys(out.payloads.event).sort());
check('payload certificate: без полей booking/event', same(Object.keys(out.payloads.certificate).sort(), certKeys), Object.keys(out.payloads.certificate).sort());
check('payload e-mail: телефон не отправляется', same(Object.keys(out.payloads.email).sort(), emailBookingKeys) && out.payloads.email.contact === 'E-mail' && out.payloads.email.email === 'anna@example.org' && !('phone' in out.payloads.email), Object.keys(out.payloads.email).sort());
check('payload: нет служебных ключей и чужих значений', !('Тип заявки' in out.payloads.booking) && !('Согласие на обработку персональных данных' in out.payloads.booking) && out.payloads.event.format === 'Корпоратив' && out.payloads.certificate.sum === '2000');
check('F5: значения по умолчанию не подставляются', out.fields.booking.people === '' && out.fields.event.guests === '' && out.fields.event.format === '' && out.fields.sum === '' && out.fields.commentMax === 1500, out.fields);
check('F5: min дат заполнен', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(out.fields.booking.dateMin) && /^\d{4}-\d{2}-\d{2}$/.test(out.fields.event.eventDateMin), out.fields);
check('F12: по умолчанию телефон, e-mail скрыт', out.contacts.initial.contact === 'Телефон' && !out.contacts.initial.phoneHidden && !out.contacts.initial.phoneDisabled && out.contacts.initial.emailHidden && out.contacts.initial.emailDisabled, out.contacts.initial);
check('F12: E-mail показывает почту и выключает телефон', out.contacts.email.phoneHidden && out.contacts.email.phoneDisabled && !out.contacts.email.emailHidden && !out.contacts.email.emailDisabled && out.contacts.email.emailRequired, out.contacts.email);
check('F12: Telegram и MAX оставляют телефон', ['telegram','max'].every(k => !out.contacts[k].phoneHidden && !out.contacts[k].phoneDisabled && out.contacts[k].emailHidden && out.contacts[k].emailDisabled), out.contacts.telegram);
const fullPhone = '+7(908)540-38-88';
const progressive = ['+7(9','+7(90','+7(908','+7(908)5','+7(908)54','+7(908)540','+7(908)540-3','+7(908)540-38','+7(908)540-38-8',fullPhone];
check('маска: посимвольный ввод +7(XXX)XXX-XX-XX', same(out.phones.cases.slice(0,10).map(x => x.after), progressive) && out.phones.cases[9].caret === fullPhone.length, out.phones.cases.slice(0,10));
check('маска: код страны 7/8 и старый формат с пробелами', out.phones.cases.slice(10,14).every(x => x.after === fullPhone), out.phones.cases.slice(10,14));
check('маска: 11-я цифра отсекается', out.phones.cases[14].after === fullPhone, out.phones.cases[14]);
check('маска: backspace не застревает на литералах', same(out.phones.backs, ['+7(908)540-38-8','+7(908)540-38','+7(908)540-3','+7(908)540','+7(908)54','+7(908)5','+7(908','+7(90','+7(9','+7','+7','+7']), out.phones.backs);
check('маска: +7( подставляется при фокусе', out.phones.focusPrefill === '+7(', out.phones.focusPrefill);
check('422: текст сервера, фокус и aria на поле', out.fieldError.first.text === 'Укажите корректный номер телефона.' && out.fieldError.first.role === 'alert' && out.fieldError.first.focus === 'phone' && out.fieldError.first.invalid === 'true' && out.fieldError.first.described === 'formError', out.fieldError.first);
check('новая 422 снимает aria со старого поля', out.fieldError.second.text === 'Укажите имя.' && out.fieldError.second.phoneInvalid === null && out.fieldError.second.phoneDescribed === null && out.fieldError.second.nameInvalid === 'true' && out.fieldError.second.nameDescribed === 'formError', out.fieldError.second);
check('запоздалый успех не стирает новый черновик', raceOk(out.race.success), out.race.success);
check('запоздалая ошибка не попадает в новый черновик', raceOk(out.race.error), out.race.error);
check('во время запроса aria-busy и кнопка выключены', out.timeout.during.busy === 'true' && out.timeout.during.disabled && out.timeout.during.text === 'Отправляем…', out.timeout.during);
check('таймаут 25 с: ошибка, кнопка активна, aria-busy снят', out.timeout.timeoutMs && !out.timeout.after.busy && !out.timeout.after.disabled && !out.timeout.after.formHidden && !out.timeout.after.errorHidden && out.timeout.after.text.startsWith('Повторить отправку') && out.timeout.after.error === 'Сервер не ответил вовремя. Попробуйте ещё раз или позвоните: +7 (908) 540-38-88.', out.timeout);
check('успех: форма скрыта, показан успех', out.ok.formHidden && out.ok.successVisible, JSON.stringify(out.ok));
check('успех: заголовок и иконка', out.ok.h3 === 'Заявка отправлена' && out.ok.icon === '✓', `${out.ok.h3} / ${out.ok.icon}`);
check('успех: поля и согласие очищены, способ связи снова телефон', out.ok.name === '' && out.ok.phone === '' && !out.ok.consent && out.ok.formType === '' && out.ok.contact === 'Телефон' && !out.ok.phoneHidden && !out.ok.phoneDisabled && out.ok.emailHidden && out.ok.emailDisabled, out.ok);
check('503: форма остаётся, ошибка видна', !out.bad.formHidden && !out.bad.successVisible && out.bad.warning.length > 0, JSON.stringify(out.bad));
check('503: ошибка объявляется скринридером', out.bad.warningRole === 'alert');
check('503: кнопка снова активна', !out.bad.submitDisabled && out.bad.submit.startsWith('Повторить отправку'), out.bad.submit);
check('сеть: та же ветка ошибки', !out.offline.formHidden && out.offline.warning.length > 0 && !out.offline.submitDisabled);
check('stored игнорируется: обещания «сохранено» нет', out.stored.h3 === 'Заявка отправлена' && !/сохранена/i.test(out.stored.h3 + out.stored.p), `${out.stored.h3} / ${out.stored.p}`);
check('нет исключений в консоли', out.newErrors.length === 0, out.newErrors.join(' | '));

if (fails.length) {
  console.error(`\nпровалено: ${fails.length}`);
  process.exitCode = 1;
} else {
  console.log('\nвсе проверки пройдены');
}
