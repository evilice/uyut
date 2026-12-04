// Проверки формы заявки: payload, Idempotency-Key, режимы, ветки ответа,
// ошибки и фокус.
// Контракт POST /api/feedback: {success, message, field?}; ключа stored нет.
// Ответы API подменяются через window.fetch в странице — живой сервер не нужен.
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
    document.querySelector('#cards .book').click();
    const f=document.getElementById('modalForm'), e=f.elements;
    e.contact.value='Телефон';
    e.contact.dispatchEvent(new Event('change',{bubbles:true}));
    e.name.value='Тест Тестов';
    e.phone.value='+7 999 000-00-00';
    e.people.value='2';
    const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Saratov',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(Date.now()+7*864e5));
    const g=t=>parts.find(p=>p.type===t).value;
    const dateInput=document.getElementById('bookingDateInput');
    const time=document.getElementById('bookingTime');
    dateInput.value=\`\${g('year')}-\${g('month')}-\${g('day')}\`;
    dateInput.dispatchEvent(new Event('input',{bubbles:true}));
    time.value='12:00';
    time.dispatchEvent(new Event('change',{bubbles:true}));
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
    const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Saratov',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(Date.now()+7*864e5));
    const g=t=>parts.find(p=>p.type===t).value;
    const ymd=\`\${g('year')}-\${g('month')}-\${g('day')}\`;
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
      if(mode==='booking'){
        e.people.value='2';
        const di=document.getElementById('bookingDateInput'), bt=document.getElementById('bookingTime');
        di.value=ymd; di.dispatchEvent(new Event('input',{bubbles:true}));
        bt.value='12:00'; bt.dispatchEvent(new Event('change',{bubbles:true}));
      }
      if(mode==='event'){e.format.value='Корпоратив';e.guests.value='6';e.eventDate.value=ymd;e.place.value='Мастерская';}
      if(mode==='certificate'){e.sum.value='2000';}
    };
    const send=async(mode,contact)=>{
      fill(mode,contact);
      window.__sentPayload=null;
      window.__sentRequest=null;
      window.fetch=async(url,opts)=>{
        window.__sentPayload=JSON.parse(opts.body);
        window.__sentRequest={url:String(url),method:opts.method,contentType:opts.headers['Content-Type'],idempotencyKey:opts.headers['Idempotency-Key']};
        return {ok:true,status:200,json:async()=>({success:true})};
      };
      document.getElementById('modalForm').requestSubmit();
      await window.__waitFor(()=>!document.getElementById('success').classList.contains('hidden'));
      return window.__sentPayload;
    };
    return {booking:await send('booking'),event:await send('event'),certificate:await send('certificate'),email:await send('booking','E-mail'),request:window.__sentRequest,action:document.getElementById('modalForm').getAttribute('action')};
  })()`);

  const idempotency = await evaluate(`(async()=>{
    const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Saratov',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(Date.now()+7*864e5));
    const g=t=>parts.find(p=>p.type===t).value;
    const ymd=\`\${g('year')}-\${g('month')}-\${g('day')}\`;
    const fill=()=>{
      openForm('booking','Гончарный круг');
      const e=document.getElementById('modalForm').elements;
      e.contact.value='Телефон'; e.contact.dispatchEvent(new Event('change',{bubbles:true}));
      e.name.value='Анна'; e.phone.value='+7 908 540-38-88'; e.people.value='2';
      e.personalDataConsent.checked=true;
      const di=document.getElementById('bookingDateInput'), bt=document.getElementById('bookingTime');
      di.value=ymd; di.dispatchEvent(new Event('input',{bubbles:true}));
      bt.value='12:00'; bt.dispatchEvent(new Event('change',{bubbles:true}));
    };
    const f=document.getElementById('modalForm');
    const keys=[]; let attempt=0;
    window.fetch=async(url,opts)=>{
      keys.push(opts.headers['Idempotency-Key']);
      attempt+=1;
      if(attempt===1)return {ok:false,status:503,json:async()=>({success:false,message:'Не удалось отправить заявку. Повторите.'})};
      return {ok:true,status:200,json:async()=>({success:true})};
    };
    fill(); f.requestSubmit();
    await window.__waitFor(()=>!f.hasAttribute('aria-busy') && !document.getElementById('formError').hidden);
    f.requestSubmit();
    await window.__waitFor(()=>f.classList.contains('hidden'));
    fill(); f.requestSubmit();
    await window.__waitFor(()=>f.classList.contains('hidden') && document.getElementById('formError').hidden);
    return {keys};
  })()`);

  const fields = await evaluate(`(()=>{
    const f=document.getElementById('modalForm');
    f.reset();
    openForm('booking');
    const di=document.getElementById('bookingDateInput'), bt=document.getElementById('bookingTime');
    const booking={
      people:f.elements.people.value,
      dateType:di.type,
      dateMin:di.min,
      placeholder:document.querySelector('.date-placeholder')?.textContent||'',
      overlayVisible:getComputedStyle(document.querySelector('.date-placeholder')).display!=='none',
      timeValues:[...bt.options].map(o=>o.value).filter(Boolean)
    };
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
    e.phone.value='+7(908)540-38-89';
    e.phone.dispatchEvent(new Event('input',{bubbles:true}));
    const inputClear={
      errorHidden:err.hidden,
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
      inputClear,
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

  const fieldsets = await evaluate(`(()=>{
    const state=()=>({
      booking:document.getElementById('bookingFields').disabled,
      event:document.getElementById('eventFields').disabled,
      certificate:document.getElementById('certFields').disabled,
    });
    openForm('booking'); const booking=state();
    openForm('event'); const event=state();
    openForm('certificate'); const certificate=state();
    return {booking,event,certificate};
  })()`);

  const reset = await evaluate(`(async()=>{
    openForm('booking');
    const f=document.getElementById('modalForm'), e=f.elements;
    e.contact.value='Телефон';
    e.contact.dispatchEvent(new Event('change',{bubbles:true}));
    e.name.value='Анна';
    e.phone.value='+7(908)540-38-88';
    e.comment.value='комментарий';
    e.people.value='2';
    const di=document.getElementById('bookingDateInput'), bt=document.getElementById('bookingTime');
    di.value='2027-12-05'; di.dispatchEvent(new Event('input',{bubbles:true}));
    bt.value='12:00'; bt.dispatchEvent(new Event('change',{bubbles:true}));
    e.guests.value='6';
    e.place.value='Мастерская';
    e.sum.value='2000';
    e.personalDataConsent.checked=true;
    window.fetch=async()=>({ok:true,status:200,json:async()=>({success:true})});
    f.requestSubmit();
    await window.__waitFor(()=>!document.getElementById('success').classList.contains('hidden'));
    closeModal();
    openForm('booking');
    return {
      name:e.name.value, phone:e.phone.value, email:e.email.value, comment:e.comment.value,
      people:e.people.value, date:e.date.value, sum:e.sum.value, guests:e.guests.value, place:e.place.value,
      dateInput:document.getElementById('bookingDateInput').value,
      time:document.getElementById('bookingTime').value,
      overlayVisible:getComputedStyle(document.querySelector('.date-placeholder')).display!=='none',
      contact:e.contact.value,
      phoneHidden:document.getElementById('phoneField').hidden, phoneDisabled:e.phone.disabled,
      emailHidden:document.getElementById('emailField').hidden,
      consent:e.personalDataConsent.checked,
      successHidden:document.getElementById('success').classList.contains('hidden'),
      formVisible:!f.classList.contains('hidden'),
    };
  })()`);

  const abortBranch = await evaluate(`(async()=>{
    window.fetch=async()=>{throw new DOMException('Aborted','AbortError');};
    openForm('booking');
    const f=document.getElementById('modalForm'), e=f.elements;
    e.contact.value='Телефон';
    e.contact.dispatchEvent(new Event('change',{bubbles:true}));
    e.name.value='Анна';
    e.phone.value='+7(908)540-38-88';
    e.personalDataConsent.checked=true;
    f.requestSubmit();
    await window.__waitFor(()=>!document.getElementById('formError').hidden);
    return {
      text:document.getElementById('formError').textContent,
      disabled:document.getElementById('submitRequest').disabled,
    };
  })()`);

  const digits = await evaluate(`(async()=>{
    const results=[];
    const tryPhone=async(value)=>{
      openForm('booking');
      const f=document.getElementById('modalForm'), e=f.elements;
      e.contact.value='Телефон';
      e.contact.dispatchEvent(new Event('change',{bubbles:true}));
      e.name.value='Анна';
      e.personalDataConsent.checked=true;
      e.phone.value=value;
      let called=false;
      window.fetch=async()=>{called=true;return {ok:true,status:200,json:async()=>({success:true})};};
      f.requestSubmit();
      if(e.phone.validationMessage){
        results.push({value,blocked:true,called,validity:e.phone.validationMessage});
      }else{
        await window.__waitFor(()=>called);
        results.push({value,blocked:false,called,validity:''});
      }
    };
    await tryPhone('1 2 3 4 5 6 7 8 9');
    await tryPhone('1234567890123456');
    await tryPhone('9085403888');
    await tryPhone('89085403888');
    await tryPhone('123456789012345');
    return results;
  })()`);

  const draft = await evaluate(`(()=>{
    openForm('booking','Гончарный круг');
    const f=document.getElementById('modalForm'), e=f.elements;
    e.name.value='Черновик';
    e.phone.value='+7(908)540-38-88';
    e.comment.value='заметка';
    closeModal();
    openForm('booking','Гончарный круг');
    const kept={
      name:e.name.value, phone:e.phone.value, comment:e.comment.value,
      title:document.getElementById('workshopTitle').textContent,
      workshop:document.getElementById('workshopInput').value,
    };
    closeModal();
    openForm('booking');
    const fallback={
      title:document.getElementById('workshopTitle').textContent,
      workshop:document.getElementById('workshopInput').value,
    };
    return {kept,fallback};
  })()`);

  const blur = await evaluate(`(()=>{
    openForm('booking');
    const p=document.getElementById('modalForm').elements.phone;
    p.value='8 908 540-38-88';
    p.dispatchEvent(new Event('blur'));
    return p.value;
  })()`);

  const hiddenField = await evaluate(`(async()=>{
    openForm('booking');
    const f=document.getElementById('modalForm'), e=f.elements;
    e.contact.value='Телефон';
    e.contact.dispatchEvent(new Event('change',{bubbles:true}));
    e.name.value='Анна';
    e.phone.value='+7(908)540-38-88';
    e.personalDataConsent.checked=true;
    window.fetch=async()=>({ok:false,status:422,json:async()=>({success:false,message:'Укажите адрес электронной почты.',field:'email'})});
    f.requestSubmit();
    await window.__waitFor(()=>!document.getElementById('formError').hidden);
    return {
      focusId:document.activeElement?.id||'',
      focusName:document.activeElement?.name||'',
      emailInvalid:e.email.getAttribute('aria-invalid'),
    };
  })()`);

  const htmlMessage = await evaluate(`(async()=>{
    openForm('booking');
    const f=document.getElementById('modalForm'), e=f.elements;
    e.contact.value='Телефон';
    e.contact.dispatchEvent(new Event('change',{bubbles:true}));
    e.name.value='Анна';
    e.phone.value='+7(908)540-38-88';
    e.personalDataConsent.checked=true;
    window.fetch=async()=>({ok:false,status:503,json:async()=>({success:false,message:'<b>текст</b> и <i>курсив</i>'})});
    f.requestSubmit();
    await window.__waitFor(()=>!document.getElementById('formError').hidden);
    const err=document.getElementById('formError');
    return {text:err.textContent, hasB:!!err.querySelector('b'), hasI:!!err.querySelector('i')};
  })()`);

  const dateTime = await evaluate(`(async()=>{
    const f=document.getElementById('modalForm'), e=f.elements;
    const di=document.getElementById('bookingDateInput'), bt=document.getElementById('bookingTime');
    const send=(el,value)=>{el.value=value;el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));};
    const saratov=(d=new Date())=>{
      const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Saratov',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(d);
      const g=t=>parts.find(p=>p.type===t).value;
      return {ymd:\`\${g('year')}-\${g('month')}-\${g('day')}\`};
    };
    const addDays=(ymd,n)=>{
      const [y,m,d]=ymd.split('-').map(Number);
      const dt=new Date(Date.UTC(y,m-1,d+n));
      return dt.toISOString().slice(0,10);
    };
    const fillCommon=()=>{
      e.contact.value='Телефон';
      e.contact.dispatchEvent(new Event('change',{bubbles:true}));
      e.name.value='Анна';
      e.phone.value='+7(908)540-38-88';
      e.personalDataConsent.checked=true;
    };
    const overlay=()=>getComputedStyle(document.querySelector('.date-placeholder')).display!=='none';
    const wrap=di.closest('.date-input-wrap');
    openForm('booking');
    const initial={visible:overlay(),hasValue:wrap.classList.contains('has-value')};
    di.focus();
    const focused={visible:overlay()};
    di.blur();
    const today=saratov().ymd, tomorrow=addDays(today,1), yesterday=addDays(today,-1);
    send(di,tomorrow);
    const withValue={visible:overlay(),hasValue:wrap.classList.contains('has-value')};
    send(di,'');
    const cleared={visible:overlay(),hasValue:wrap.classList.contains('has-value')};
    send(bt,'12:00');
    const timeOnly={msg:bt.validationMessage};
    send(bt,'');
    send(di,tomorrow);
    const dateOnly={msg:bt.validationMessage};
    send(di,yesterday); send(bt,'12:00');
    const pastDate={msg:di.validationMessage};
    send(di,tomorrow);
    const fixedDate={dateMsg:di.validationMessage,timeMsg:bt.validationMessage};
    const RealDate=window.Date;
    const freeze=iso=>{window.Date=class extends RealDate{constructor(...a){super(...(a.length?a:[iso]));}static now(){return new RealDate(iso).getTime();}};};
    freeze('2026-11-30T11:00:00Z');
    openForm('booking');
    const frozenToday=saratov().ymd;
    send(di,frozenToday); send(bt,'11:00');
    const frozenPast={msg:bt.validationMessage};
    send(bt,'12:00');
    const frozenStillPast={msg:bt.validationMessage};
    send(di,addDays(frozenToday,1));
    const frozenFixedDate={dateMsg:di.validationMessage,timeMsg:bt.validationMessage};
    window.Date=RealDate;
    openForm('booking');
    send(di,tomorrow); send(bt,'');
    const staleBefore={msg:bt.validationMessage};
    closeModal(); openForm('booking');
    const staleAfterOpen={msg:bt.validationMessage};
    send(di,'');
    const staleCleared={msg:bt.validationMessage};
    fillCommon();
    window.fetch=async()=>({ok:true,status:200,json:async()=>({success:true})});
    f.requestSubmit();
    await window.__waitFor(()=>!document.getElementById('success').classList.contains('hidden'));
    const emptySubmit={hidden:f.classList.contains('hidden')};
    openForm('booking');
    fillCommon(); send(di,tomorrow); send(bt,'12:00');
    window.fetch=async()=>({ok:false,status:422,json:async()=>({success:false,message:'Дата и время не могут быть в прошлом.',field:'date'})});
    f.requestSubmit();
    await window.__waitFor(()=>!document.getElementById('formError').hidden);
    const serverDate={focus:document.activeElement?.id||'',invalid:di.getAttribute('aria-invalid'),described:di.getAttribute('aria-describedby')||'',hint:document.getElementById('bookingDateHint').textContent};
    return {initial,focused,withValue,cleared,timeOnly,dateOnly,pastDate,fixedDate,frozenPast,frozenStillPast,frozenFixedDate,staleBefore,staleAfterOpen,staleCleared,emptySubmit,serverDate};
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
  return { payloads, idempotency, fields, contacts, phones, fieldError, fieldsets, reset, abortBranch, digits, draft, blur, hiddenField, htmlMessage, dateTime, race, timeout, ok, bad, offline, stored, newErrors: errors.slice(before) };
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
check('payload booking: дата собирается из нативных контролов', /^\d{4}-\d{2}-\d{2}T12:00$/.test(out.payloads.booking.date) && out.payloads.booking.people === '2', out.payloads.booking);
check('поля: участники по умолчанию 1, остальные значения не подставляются', out.fields.booking.people === '1' && out.fields.event.guests === '' && out.fields.event.format === '' && out.fields.sum === '' && out.fields.commentMax === 1500, out.fields);
check('поля: дата — нативный date, min сегодня, плейсхолдер и 16 слотов', out.fields.booking.dateType === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(out.fields.booking.dateMin) && out.fields.booking.placeholder === 'дд.мм.гггг' && out.fields.booking.overlayVisible && same(out.fields.booking.timeValues, ['11:00','11:30','12:00','12:30','13:00','13:30','14:00','14:30','15:00','15:30','16:00','16:30','17:00','17:30','18:00','18:30']) && /^\d{4}-\d{2}-\d{2}$/.test(out.fields.event.eventDateMin), out.fields);
check('поля: overlay даты виден пустым, скрыт при фокусе и значении, возвращается после очистки',
  out.dateTime.initial.visible && !out.dateTime.initial.hasValue && !out.dateTime.focused.visible &&
  !out.dateTime.withValue.visible && out.dateTime.withValue.hasValue &&
  out.dateTime.cleared.visible && !out.dateTime.cleared.hasValue, out.dateTime);
check('поля: дата/время — русские сообщения для неполной пары',
  out.dateTime.timeOnly.msg === 'Укажите дату.' && out.dateTime.dateOnly.msg === 'Укажите время.' &&
  out.dateTime.pastDate.msg === 'Дата и время не могут быть в прошлом.', out.dateTime);
check('поля: исправление одной половины пары снимает stale-ошибку',
  out.dateTime.fixedDate.dateMsg === '' && out.dateTime.fixedDate.timeMsg === '', out.dateTime.fixedDate);
check('поля: «сегодня + прошедший слот» блокируется при фиксированном времени',
  out.dateTime.frozenPast.msg === 'Дата и время не могут быть в прошлом.' &&
  out.dateTime.frozenStillPast.msg === 'Дата и время не могут быть в прошлом.' &&
  out.dateTime.frozenFixedDate.dateMsg === '' && out.dateTime.frozenFixedDate.timeMsg === '', out.dateTime);
check('поля: stale customValidity переживает закрытие, но очищается вместе с датой',
  out.dateTime.staleBefore.msg === 'Укажите время.' && out.dateTime.staleAfterOpen.msg === 'Укажите время.' &&
  out.dateTime.staleCleared.msg === '', out.dateTime);
check('поля: пустая необязательная дата отправляется', out.dateTime.emptySubmit.hidden, out.dateTime.emptySubmit);
check('поля: серверная ошибка date фокусирует видимое поле и сохраняет подсказку',
  out.dateTime.serverDate.focus === 'bookingDateInput' && out.dateTime.serverDate.invalid === 'true' &&
  out.dateTime.serverDate.described.includes('bookingDateHint') && out.dateTime.serverDate.described.includes('formError') &&
  out.dateTime.serverDate.hint.includes('дд.мм.гггг'), out.dateTime.serverDate);
check('контакт: по умолчанию телефон, e-mail скрыт', out.contacts.initial.contact === 'Телефон' && !out.contacts.initial.phoneHidden && !out.contacts.initial.phoneDisabled && out.contacts.initial.emailHidden && out.contacts.initial.emailDisabled, out.contacts.initial);
check('контакт: E-mail показывает почту и выключает телефон', out.contacts.email.phoneHidden && out.contacts.email.phoneDisabled && !out.contacts.email.emailHidden && !out.contacts.email.emailDisabled && out.contacts.email.emailRequired, out.contacts.email);
check('контакт: Telegram и MAX оставляют телефон', ['telegram','max'].every(k => !out.contacts[k].phoneHidden && !out.contacts[k].phoneDisabled && out.contacts[k].emailHidden && out.contacts[k].emailDisabled), out.contacts.telegram);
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

// Отправка: контракт запроса, режимы, сброс, клиентские проверки.
check('отправка: action=/api/feedback, POST, application/json',
  out.payloads.action === '/api/feedback' && new URL(out.payloads.request.url).pathname === '/api/feedback' &&
  out.payloads.request.method === 'POST' && out.payloads.request.contentType === 'application/json', out.payloads.request);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
check('отправка: Idempotency-Key передан заголовком', uuid.test(out.payloads.request.idempotencyKey), out.payloads.request);
check('отправка: повтор после 503 использует тот же ключ, после успеха — новый',
  out.idempotency.keys.length === 3 && uuid.test(out.idempotency.keys[0]) &&
  out.idempotency.keys[0] === out.idempotency.keys[1] &&
  out.idempotency.keys[2] !== out.idempotency.keys[1], out.idempotency.keys);
check('отправка: fieldset booking — event/cert выключены', same(out.fieldsets.booking, { booking: false, event: true, certificate: true }), out.fieldsets.booking);
check('отправка: fieldset event — booking/cert выключены', same(out.fieldsets.event, { booking: true, event: false, certificate: true }), out.fieldsets.event);
check('отправка: fieldset certificate — booking/event выключены', same(out.fieldsets.certificate, { booking: true, event: true, certificate: false }), out.fieldsets.certificate);
check('отправка: после успеха и переоткрытия поля пусты, участники снова 1, канал снова Телефон',
  out.reset.name === '' && out.reset.phone === '' && out.reset.email === '' && out.reset.comment === '' &&
  out.reset.people === '1' && out.reset.date === '' && out.reset.dateInput === '' && out.reset.time === '' &&
  out.reset.overlayVisible && out.reset.sum === '' && out.reset.guests === '' && out.reset.place === '' &&
  out.reset.contact === 'Телефон' && !out.reset.phoneHidden && !out.reset.phoneDisabled && out.reset.emailHidden &&
  !out.reset.consent && out.reset.successHidden && out.reset.formVisible, out.reset);
check('отправка: таймаут-ветка без ожидания 25 с', out.abortBranch.text.includes('не ответил вовремя') && !out.abortBranch.disabled, out.abortBranch);
const [d9, d16, d10, d11, d15] = out.digits;
check('отправка: 9 и 16 цифр блокируются клиентом (не pattern)',
  d9.blocked && d16.blocked && !d9.called && !d16.called && d9.validity === 'Укажите корректный номер телефона.', out.digits.slice(0, 2));
check('отправка: 10/11/15 цифр проходят', [d10, d11, d15].every(x => x.called && !x.blocked), out.digits.slice(2));
check('отправка: черновик common-полей живёт при переоткрытии',
  out.draft.kept.name === 'Черновик' && out.draft.kept.phone === '+7(908)540-38-88' && out.draft.kept.comment === 'заметка' &&
  out.draft.kept.title === 'Гончарный круг' && out.draft.kept.workshop === 'Гончарный круг', out.draft.kept);
check('отправка: booking без названия → fallback заголовка', out.draft.fallback.title === 'Помогите выбрать мастер-класс' && out.draft.fallback.workshop === '', out.draft.fallback);
check('отправка: ввод после ошибки скрывает ошибку и снимает aria',
  out.fieldError.inputClear.errorHidden && out.fieldError.inputClear.invalid === null && out.fieldError.inputClear.described === null, out.fieldError.inputClear);
check('отправка: blur 8 908 540-38-88 → маска +7(908)540-38-88', out.blur === '+7(908)540-38-88', out.blur);
check('отправка: field скрытого поля → фокус на formError, не на поле',
  out.hiddenField.focusId === 'formError' && out.hiddenField.focusName !== 'email' && out.hiddenField.emailInvalid === null, out.hiddenField);
check('отправка: HTML в сообщении сервера отображается как текст',
  out.htmlMessage.text.includes('<b>текст</b>') && !out.htmlMessage.hasB && !out.htmlMessage.hasI, out.htmlMessage);

if (fails.length) {
  console.error(`\nпровалено: ${fails.length}`);
  process.exitCode = 1;
} else {
  console.log('\nвсе проверки пройдены');
}
