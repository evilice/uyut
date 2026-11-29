// Проверки статического каталога (пункт 5).
// CASE=blocked — отдельный прогон: catalog.js заблокирован, карточки остаются,
// клики по «Подробнее»/«Записаться» не должны бросать исключения.
import { withBrowser } from './cdp.mjs';

const CASE = process.env.CASE || 'main';
const fails = [];
const check = (name, ok, detail = '') => {
  if (!ok) fails.push(name + (detail ? ': ' + detail : ''));
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? ' → ' + detail : ''));
};

if (CASE === 'blocked') {
  const out = await withBrowser(async ({ evaluate, errors, sleep }) => {
    const before = errors.length;
    const cards = await evaluate(`document.querySelectorAll('#cards .work-card').length`);
    const pics = await evaluate(`document.querySelectorAll('#cards picture').length`);
    const filter = await evaluate(`(async()=>{
      const wrap=document.getElementById('workFilters');
      const cards=[...document.querySelectorAll('#cards .work-card')];
      const empty=document.getElementById('workEmpty');
      const tick=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const state=()=>({
        visible:cards.filter(c=>!c.hidden&&getComputedStyle(c).display!=='none').length,
        pressed:[...wrap.querySelectorAll('[aria-pressed="true"]')].map(b=>b.dataset.filter),
        emptyVisible:!empty.hidden&&getComputedStyle(empty).display!=='none',
      });
      const initial=state();
      wrap.querySelector('[data-filter="newyear"]').click();
      await tick();
      const newyear=state();
      wrap.querySelector('[data-filter="all"]').click();
      await tick();
      return {
        ready:document.documentElement.classList.contains('filters-ready'),
        panel:getComputedStyle(wrap).display,
        initial, newyear, all:state(),
      };
    })()`);
    const degraded = await evaluate(`(()=>{
      const actions=document.querySelector('#cards .card-actions');
      return {
        class:document.documentElement.classList.contains('catalog-unavailable'),
        actions:getComputedStyle(actions).display,
        note:document.querySelector('.catalog-unavailable-note')?.textContent||'',
      };
    })()`);
    await evaluate(`document.querySelector('#cards .book').click(); 'x'`);
    await sleep(80);
    await evaluate(`document.querySelector('#modal [data-close]')?.click(); 'x'`);
    await evaluate(`document.querySelector('#cards .detail').click(); 'x'`);
    await sleep(80);
    return { cards, pics, filter, degraded, newErrors: errors.slice(before) };
  }, {
    beforeNavigate: async ({ call }) => {
      await call('Network.enable');
      await call('Network.setBlockedURLs', { urls: ['*catalog.js*'] });
    },
  });
  check('карточки видны без catalog.js', out.cards > 0, String(out.cards));
  check('picture на месте без catalog.js', out.pics === out.cards, `${out.pics}/${out.cards}`);
  check('фильтр инициализирован без catalog.js', out.filter.ready === true && out.filter.panel === 'flex', `${out.filter.ready}/${out.filter.panel}`);
  check('без catalog.js: newyear → 0 карточек и заглушка', out.filter.newyear.visible === 0 && out.filter.newyear.emptyVisible && out.filter.newyear.pressed.join(',') === 'newyear', JSON.stringify(out.filter.newyear));
  check('без catalog.js: all возвращает карточки', out.filter.all.visible === out.cards && !out.filter.all.emptyVisible && out.filter.all.pressed.join(',') === 'all', JSON.stringify(out.filter.all));
  check('без catalog.js: CTA скрыты и есть пояснение', out.degraded.class && out.degraded.actions === 'none' && out.degraded.note.length > 0, JSON.stringify(out.degraded));
  check('клики не бросают исключений', out.newErrors.length === 0, out.newErrors.join(' | '));
} else {
  const out = await withBrowser(async ({ evaluate, errors }) => {
    const before = errors.length;
    const r = await evaluate(`(async()=>{
      const N = Array.isArray(window.WORKSHOPS) ? window.WORKSHOPS.length : 0;
      const cards = [...document.querySelectorAll('#cards .work-card')];
      const details = [...document.querySelectorAll('#cards .detail')].map(b => +b.dataset.i);
      const books = [...document.querySelectorAll('#cards .book')].map(b => +b.dataset.i);
      const sorted = details.slice().sort((a, b) => a - b);
      const expected = Array.from({ length: N }, (_, i) => i);
      const pictures = document.querySelectorAll('#cards picture').length;
      const avif = document.querySelectorAll('#cards picture source[type="image/avif"]').length;
      const prices = [...document.querySelectorAll('#cards .price')].map(p => p.textContent);
      const alts = [...document.querySelectorAll('#cards .work-visual img')].map(i => i.getAttribute('alt') || '');
      const stepsCheck = (() => {
        document.querySelector('#cards .detail').click();
        const d = document.getElementById('detailModal');
        const w = window.WORKSHOPS[0];
        const got = [...d.querySelectorAll('#detailSteps li')].map(li => li.textContent);
        const res = { count: got.length, expected: w.steps.length, equal: got.every((x, i) => x === w.steps[i]), entity: got.some(x => x.includes('&amp;')) };
        d.querySelector('[data-detail-close]').click();
        return res;
      })();
      return {
        N, cards: cards.length, pictures, avif,
        detailsOk: JSON.stringify(sorted) === JSON.stringify(expected),
        pairsOk: details.length === books.length && details.every((v, i) => v === books[i]),
        pricesOk: prices.length === N && prices.every(p => p.includes('₽') && !p.includes('&nbsp;') && p.split('₽')[0].trim().length > 0),
        altOk: alts.length === N && alts.every(a => a.length > 0),
        stepsCheck,
        catalogLoaded: N > 0 && cards.length === N,
      };
    })()`);
    const filter = await evaluate(`(async()=>{
      const wrap=document.getElementById('workFilters');
      const grid=document.getElementById('cards');
      const cards=[...document.querySelectorAll('#cards .work-card')];
      const empty=document.getElementById('workEmpty');
      const buttons=[...wrap.querySelectorAll('.work-filter')];
      const tick=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const state=()=>({
        visible:cards.filter(c=>!c.hidden&&getComputedStyle(c).display!=='none').length,
        pressed:[...wrap.querySelectorAll('[aria-pressed="true"]')].map(b=>b.dataset.filter),
        emptyHidden:empty.hidden,
        emptyVisible:!empty.hidden&&getComputedStyle(empty).display!=='none',
      });
      const click=async key=>{
        wrap.querySelector('[data-filter="'+key+'"]').click();
        await tick();
        return state();
      };
      const initial=state();
      const newyear=await click('newyear');
      const kids=await click('kids');
      const kidsCheck=cards.every(c=>{
        const tags=(c.dataset.tags||'').split(' ');
        return c.hidden!==tags.includes('kids');
      });
      const kidsTitles=cards.filter(c=>!c.hidden).map(c=>c.querySelector('h3').textContent);
      const first=cards.find(c=>!c.hidden);
      first.querySelector('.detail').click();
      const detail=document.getElementById('detailModal');
      const detailOpen=detail.open, detailTitle=document.getElementById('detailTitle').textContent;
      detail.querySelector('[data-detail-close]').click();
      first.querySelector('.book').click();
      const modal=document.getElementById('modal');
      const bookingOpen=modal.open, bookingWorkshop=document.getElementById('workshopInput').value;
      modal.querySelector('[data-close]').click();
      const all=await click('all');
      return {
        outside:!grid.contains(wrap),
        first:buttons[0]?.dataset.filter,
        last:buttons.at(-1)?.dataset.filter,
        initial,newyear,kids,kidsCheck,kidsTitles,all,
        detailOpen,detailTitle,bookingOpen,bookingWorkshop,
        cardsInDom:cards.length,
        dataI:cards.map(c=>c.querySelector('.detail').dataset.i).join(','),
      };
    })()`);
    const degraded = await evaluate(`(()=>{
      const actions=document.querySelector('#cards .card-actions');
      return {
        class:document.documentElement.classList.contains('catalog-unavailable'),
        actions:getComputedStyle(actions).display,
        note:!!document.querySelector('.catalog-unavailable-note'),
      };
    })()`);
    return { ...r, filter, degraded, newErrors: errors.slice(before) };
  });

  check('catalog.js загрузился', out.catalogLoaded, `N=${out.N}, cards=${out.cards}`);
  check('карточек = N', out.cards === out.N, `${out.cards}/${out.N}`);
  check('picture = N', out.pictures === out.N, `${out.pictures}/${out.N}`);
  check('AVIF = N', out.avif === out.N, `${out.avif}/${out.N}`);
  check('data-i = 0…N−1', out.detailsOk);
  check('data-i у .detail и .book совпадают', out.pairsOk);
  check('цены с ₽ и без HTML-сущностей', out.pricesOk);
  check('alt заполнен', out.altOk);
  check('шаги в модалке = данным', out.stepsCheck.count === out.stepsCheck.expected && out.stepsCheck.equal && !out.stepsCheck.entity, JSON.stringify(out.stepsCheck));
  check('#workFilters есть и вне #cards', out.filter.outside === true);
  check('первая кнопка newyear, последняя all', out.filter.first === 'newyear' && out.filter.last === 'all', `${out.filter.first}/${out.filter.last}`);
  check('после инициализации активна только «Все»', out.filter.initial.pressed.length === 1 && out.filter.initial.pressed[0] === 'all', out.filter.initial.pressed.join(','));
  check('после инициализации видны все карточки', out.filter.initial.visible === out.N && out.filter.initial.emptyHidden === true, `${out.filter.initial.visible}/${out.N}`);
  check('newyear → 0 карточек и видимая заглушка', out.filter.newyear.visible === 0 && out.filter.newyear.emptyVisible && out.filter.newyear.pressed.join(',') === 'newyear', JSON.stringify(out.filter.newyear));
  check('kids → только карточки с kids', out.filter.kidsCheck && out.filter.kids.pressed.join(',') === 'kids', `${out.filter.kids.visible} видимых`);
  check('kids → включает «Картину Чебурашка»', out.filter.kidsTitles.includes('Картина Чебурашка'), out.filter.kidsTitles.join(' | '));
  check('all → все карточки, заглушка скрыта', out.filter.all.visible === out.N && out.filter.all.emptyHidden && out.filter.all.pressed.join(',') === 'all', JSON.stringify(out.filter.all));
  check('карточки не удалены, data-i по порядку', out.filter.cardsInDom === out.N && out.filter.dataI === Array.from({ length: out.N }, (_, i) => i).join(','), out.filter.dataI);
  check('«Подробнее» работает после фильтрации', out.filter.detailOpen === true && out.filter.detailTitle.length > 0, JSON.stringify({ open: out.filter.detailOpen, title: out.filter.detailTitle }));
  check('«Записаться» работает после фильтрации', out.filter.bookingOpen === true && out.filter.bookingWorkshop.length > 0, JSON.stringify({ open: out.filter.bookingOpen, workshop: out.filter.bookingWorkshop }));
  check('с catalog.js CTA доступны', out.degraded.class === false && out.degraded.actions === 'flex' && out.degraded.note === false, JSON.stringify(out.degraded));
  check('нет исключений в консоли', out.newErrors.length === 0, out.newErrors.join(' | '));
}

if (fails.length) {
  console.error(`\nпровалено: ${fails.length}`);
  process.exitCode = 1;
} else {
  console.log('\nвсе проверки пройдены');
}
