// Мобильное меню: при прокрутке шапка должна оставаться sticky, а меню — под шапкой.
// Регресс на body.lock: overflow:hidden на body ломал position:sticky у шапки.
import { withBrowser } from './cdp.mjs';

const fails = [];
const check = (name, ok, detail = '') => {
  if (!ok) fails.push(name);
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? ' → ' + detail : ''));
};

const out = await withBrowser(async ({ evaluate, sleep }) => {
  await evaluate(`document.documentElement.style.scrollBehavior='auto'; 'ok'`);
  const y = await evaluate(`Math.round(document.querySelector('.certificate').getBoundingClientRect().top+scrollY)`);
  await evaluate(`window.scrollTo(0, ${y}); 'ok'`);
  await sleep(400);

  const before = await evaluate(`(()=>{const h=document.querySelector('.site-header').getBoundingClientRect();return {scrollY,headerTop:h.top,headerBottom:h.bottom}})()`);
  check('шапка sticky до открытия меню', Math.abs(before.headerTop) < 1, JSON.stringify(before));

  await evaluate(`document.querySelector('#burger').click(); 'ok'`);
  await sleep(300);
  const open = await evaluate(`(()=>{
    const h=document.querySelector('.site-header').getBoundingClientRect();
    const m=document.querySelector('#mobileMenu').getBoundingClientRect();
    return {
      scrollY,
      headerTop:h.top,
      headerBottom:h.bottom,
      open:document.querySelector('#mobileMenu').classList.contains('open'),
      display:getComputedStyle(document.querySelector('#mobileMenu')).display,
      bodyLock:document.body.classList.contains('lock'),
      menuTop:m.top,
      menuBottom:m.bottom,
      links:[...document.querySelectorAll('#mobileMenu a')].filter(a=>a.getBoundingClientRect().height>0).length
    };
  })()`);

  check('меню открылось', open.open && open.display === 'block', JSON.stringify(open));
  check('шапка осталась sticky', Math.abs(open.headerTop) < 1, JSON.stringify(open));
  check('меню начинается под шапкой', open.menuTop >= open.headerBottom - 1 && open.menuTop <= open.headerBottom + 2, JSON.stringify(open));
  check('меню помещается в экран', open.menuBottom <= 844 + 1, JSON.stringify(open));
  check('фон не заблокирован', open.bodyLock === false, JSON.stringify(open));
  check('ссылки меню видимы', open.links >= 6, String(open.links));

  await evaluate(`document.querySelector('#burger').click(); 'ok'`);
  await sleep(250);
  const closed = await evaluate(`(()=>{const h=document.querySelector('.site-header').getBoundingClientRect();return {open:document.querySelector('#mobileMenu').classList.contains('open'),headerTop:h.top}})()`);
  check('меню закрылось', closed.open === false, JSON.stringify(closed));
  check('шапка sticky после закрытия', Math.abs(closed.headerTop) < 1, JSON.stringify(closed));

  return { before, open, closed };
}, {
  beforeNavigate: async ({ call }) => {
    await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, screenWidth: 390, screenHeight: 844 });
    await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  },
});

console.log('\n' + JSON.stringify(out));
if (fails.length) { console.error(`\nпровалено: ${fails.length}`); process.exitCode = 1; }
else console.log('\nвсе проверки пройдены');
