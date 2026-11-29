// Скриншоты карточки формы по режимам (F10): booking / event / certificate.
// Один процесс = одна ширина; цикл по ширинам — в README.
// Внешние параметры: CDP_URL, SHOT_W, SHOT_H, SHOT_TAG, SHOT_OUT.
// Карточка может быть выше вьюпорта — выбран вариант captureBeyondViewport: true
// с clip по абсолютному rect (F10.4).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withBrowser } from './cdp.mjs';

const W = Number(process.env.SHOT_W || 1440);
const H = Number(process.env.SHOT_H || 900);
const TAG = process.env.SHOT_TAG || 'form';
const OUT = process.env.SHOT_OUT || '/tmp/uyut-shots';
const MODES = ['booking', 'event', 'certificate'];

mkdirSync(OUT, { recursive: true });

const out = await withBrowser(async ({ call, evaluate }) => {
  // Анимации выключены, .reveal видим — как в screenshots.mjs.
  // Внутренний скролл .form-fields раскрыт только для снимка: иначе поля
  // режима ниже fold не попали бы в кадр и «до/после» было бы не сравнить.
  await evaluate(`(()=>{
    const s=document.createElement('style');
    s.textContent='*,*::before,*::after{transition:none!important;animation:none!important}.reveal{opacity:1!important;transform:none!important}'+
      'dialog.modal{height:auto!important;max-height:none!important;overflow:visible!important}'+
      '.modal-card{max-height:none!important;overflow:visible!important}.form-fields{overflow:visible!important}';
    document.head.appendChild(s);
    return 'ok';
  })()`);

  const files = [];
  for (const mode of MODES) {
    await evaluate(`openForm(${JSON.stringify(mode)}); 'ok'`);
    await evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); 'ok'`);
    // Абсолютные координаты карточки; window.scrollX/Y — только в странице.
    const rect = await evaluate(`(()=>{
      const r = document.querySelector('#modal .modal-card').getBoundingClientRect();
      return { x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height };
    })()`);
    if (!(rect.width > 0 && rect.height > 0)) throw new Error(`пустой rect карточки: ${JSON.stringify(rect)}`);
    const shot = await call('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: { ...rect, scale: 1 },
    });
    const file = join(OUT, `form-${TAG}-${mode}-${W}.png`);
    writeFileSync(file, Buffer.from(shot.data, 'base64'));
    files.push({ mode, file, ...rect });
  }

  return {
    files,
    overflowX: await evaluate(`document.documentElement.scrollWidth - document.documentElement.clientWidth`),
  };
}, {
  beforeNavigate: async ({ call }) => {
    await call('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  },
  waitReady: true,
});

console.log(JSON.stringify(out));