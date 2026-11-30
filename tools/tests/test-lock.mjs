import { withBrowser } from './cdp.mjs';

const out = await withBrowser(async ({ call, evaluate, sleep }) => {
  const L = [];
  const state = () => evaluate(`({
    modal:document.getElementById('modal').open,
    detail:document.getElementById('detailModal').open,
    bodyLock:document.body.classList.contains('lock'),
    htmlLock:document.documentElement.classList.contains('lock'),
    scrollY:window.scrollY,
    bodyWidth:document.body.getBoundingClientRect().width,
    bodyOverflow:getComputedStyle(document.body).overflow,
    htmlOverflow:getComputedStyle(document.documentElement).overflow,
    scrollable:document.documentElement.scrollHeight>window.innerHeight
  })`);
  const snap = async (label) => {
    await sleep(350);   // дождаться асинхронного события close и плавной прокрутки
    L.push([label, await state()]);
  };
  const wheel = async (deltaY, x = 10, y = 10) => {
    await call('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x, y, deltaX: 0, deltaY,
    });
    await sleep(250);
  };
  const scrollTo = async (y) => {
    await evaluate(`document.documentElement.style.scrollBehavior='auto';window.scrollTo(0,${y})`);
    await sleep(80);
  };

  await scrollTo(800);
  await snap('исходное состояние');

  await evaluate(`document.querySelector('#cards .book').click(); 'x'`);
  await snap('открыт booking');
  const wheelOpenBefore = (await state()).scrollY;
  await wheel(700);
  await wheel(-500);
  const wheelOpenAfter = (await state()).scrollY;
  L.push(['колесо при открытой форме не двигает фон', { before: wheelOpenBefore, after: wheelOpenAfter }]);

  await call('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
  });
  await call('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
  });
  await snap('закрыт booking по Esc');

  const wheelClosedBefore = (await state()).scrollY;
  await wheel(600);
  const wheelClosedAfter = (await state()).scrollY;
  L.push(['колесо после закрытия снова двигает фон', { before: wheelClosedBefore, after: wheelClosedAfter }]);

  await evaluate(`document.querySelector('#cards .detail').click(); 'x'`);
  await snap('открыт detail');
  const detailLocked = await state();
  await wheel(700);
  const detailAfterWheel = await state();
  L.push(['колесо в detail не двигает фон', { before: detailLocked.scrollY, after: detailAfterWheel.scrollY }]);

  await evaluate(`document.querySelector('#detailModal [data-detail-close]').click(); 'x'`);
  await snap('закрыт detail крестиком');

  await evaluate(`document.querySelector('#cards .detail').click(); 'x'`); await sleep(200);
  await evaluate(`document.getElementById('detailBook').click(); 'x'`);
  await snap('detail -> booking (без залипания lock)');
  await evaluate(`document.querySelector('#modal .modal-bg').click(); 'x'`);
  await snap('закрыт booking кликом по фону');

  // Touch-эмуляция: Android-подобная ширина, свайп по фону при открытой форме.
  await call('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
  });
  await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await call('Page.reload', { ignoreCache: true });
  for (let i = 0; i < 40; i++) {
    if (await evaluate(`typeof openForm === 'function'`).catch(() => false)) break;
    await sleep(100);
  }
  await scrollTo(800);
  await evaluate(`document.querySelector('#cards .book').click(); 'x'`);
  await sleep(250);
  const touchBefore = (await state()).scrollY;
  await call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 4, y: 700 }] });
  for (const y of [620, 540, 460, 380, 300, 220]) {
    await call('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 4, y }] });
  }
  await call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(350);
  const touchAfter = (await state()).scrollY;
  L.push(['touch-свайп при открытой форме не двигает фон', { before: touchBefore, after: touchAfter }]);

  return L;
});

for (const [k, v] of out) console.log(k.padEnd(48), '→', JSON.stringify(v));
