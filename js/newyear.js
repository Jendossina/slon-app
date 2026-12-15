// ===== Новогодняя тема =====
// Включается сама с 15 декабря по 14 января (до Старого Нового года) и сама
// же уходит — убирать руками после праздников не нужно. Сотрудник может
// выключить её кнопкой ❄️ в карточке приветствия: выбор помнит телефон.
//
// Что даёт: снег поверх экранов, гирлянду на шапках, отсчёт до Нового года и
// пожелание дня в карточке приветствия.
//
// Снег рисуется на одном canvas и бережёт батарею: ~30 кадров в секунду, стоп
// когда приложение свёрнуто, и совсем без анимации, если в телефоне включено
// «уменьшить движение».

const NY_OFF_KEY = 'slon-ny-off';

function nySeason(d = new Date()) {
  const m = d.getMonth(), day = d.getDate();
  return (m === 11 && day >= 15) || (m === 0 && day <= 14);
}
function nyEnabled() {
  try { return nySeason() && localStorage.getItem(NY_OFF_KEY) !== '1'; } catch(e) { return nySeason(); }
}

// ---- снег ----
let _nySnow = null;
function nyStartSnow() {
  if(_nySnow || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const c = document.createElement('canvas');
  c.id = 'ny-snow';
  c.setAttribute('aria-hidden', 'true');
  document.body.appendChild(c);
  const ctx = c.getContext('2d');
  let w = 0, h = 0, dpr = 1, flakes = [], raf = 0, last = 0;
  const resize = () => {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = window.innerWidth; h = window.innerHeight;
    c.width = w * dpr; c.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const n = Math.round(Math.min(60, Math.max(25, w * h / 9000)));
    while(flakes.length < n) flakes.push(mk(true));
    flakes.length = n;
  };
  const mk = (anyY) => ({
    x: Math.random() * w, y: anyY ? Math.random() * h : -6,
    r: 1 + Math.random() * 2.4, vy: 0.35 + Math.random() * 0.7,
    sway: Math.random() * Math.PI * 2, sw: 0.4 + Math.random() * 0.8,
    a: 0.45 + Math.random() * 0.45,
  });
  const frame = (ts) => {
    raf = requestAnimationFrame(frame);
    if(ts - last < 32) return;            // ~30 fps хватает, снег медленный
    const k = last ? Math.min((ts - last) / 16.7, 4) : 1;
    last = ts;
    ctx.clearRect(0, 0, w, h);
    const dark = document.documentElement.getAttribute('data-theme') === 'dark';
    for(const f of flakes) {
      f.y += f.vy * k; f.sway += 0.02 * k;
      f.x += Math.sin(f.sway) * f.sw * 0.5 * k;
      if(f.y > h + 6) Object.assign(f, mk(false));
      if(f.x < -6) f.x = w + 6; else if(f.x > w + 6) f.x = -6;
      // на светлой теме белый снег не виден — даём ему холодный голубой оттенок
      ctx.fillStyle = dark ? `rgba(255,255,255,${f.a})` : `rgba(160,185,215,${f.a})`;
      ctx.beginPath(); ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2); ctx.fill();
    }
  };
  const onVis = () => {
    cancelAnimationFrame(raf); last = 0;
    if(!document.hidden) raf = requestAnimationFrame(frame);
  };
  resize();
  window.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', onVis);
  raf = requestAnimationFrame(frame);
  _nySnow = () => {
    cancelAnimationFrame(raf);
    window.removeEventListener('resize', resize);
    document.removeEventListener('visibilitychange', onVis);
    c.remove(); _nySnow = null;
  };
}
function nyStopSnow() { if(_nySnow) _nySnow(); }

// ---- приветствие на главной ----
const NY_WISHES = [
  'Пусть чаевые будут щедрыми, как Дед Мороз 🎅',
  'Полной посадки и пустого стоп-листа ✨',
  'Лёгких смен и благодарных гостей 🥂',
  'Пусть каждый кальян тянется идеально 💨',
  'Тёплой команды в самый холодный вечер ☕',
  'Новых рекордов по выручке 📈',
  'Пусть гости уходят счастливыми, а возвращаются с друзьями 🎉',
  'Без опозданий и с хорошим настроением ⏰',
  'Пусть в этом году сбудется всё задуманное 🌟',
  'Улыбайтесь гостям — праздник начинается с нас 😊',
  'Пусть усталость уходит вместе с последним гостем 🌙',
  'Мандаринов, бонусов и выходных побольше 🍊',
];
function nyDayIndex(d) {
  return Math.floor((d - new Date(d.getFullYear(), 0, 0)) / 86400000);
}
function nyCountdown(d) {
  const target = new Date(d.getFullYear() + 1, 0, 1);
  const days = Math.ceil((target - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
  if(d.getMonth() === 0) return t('ny.happy', {year: d.getFullYear()});
  if(days === 1) return t('ny.tomorrow');
  return t('ny.countdown', {n: days, word: nyDaysWord(days)});
}
function nyDaysWord(n) {
  const a = n % 10, b = n % 100;
  if(a === 1 && b !== 11) return 'день';
  if(a >= 2 && a <= 4 && (b < 12 || b > 14)) return 'дня';
  return 'дней';
}

function renderNewYear() {
  ['ny-welcome', 'ny-toggle'].forEach(id => document.getElementById(id)?.remove());
  const card = document.querySelector('#screen-home .welcome');
  if(!card || !nySeason()) return;
  // Переключатель живёт в карточке приветствия: в шапке третья кнопка
  // переносила название заведения на вторую строку.
  const on = nyEnabled();
  const btn = document.createElement('button');
  btn.id = 'ny-toggle'; btn.type = 'button'; btn.textContent = '❄️';
  btn.className = on ? '' : 'off';
  btn.setAttribute('aria-label', t(on ? 'ny.turnOff' : 'ny.turnOn'));
  btn.title = btn.getAttribute('aria-label');
  btn.onclick = toggleNewYear;
  card.appendChild(btn);
  if(!on) return;
  const d = new Date();
  const box = document.createElement('div');
  box.id = 'ny-welcome';
  box.innerHTML = `<div class="ny-count">🎁 ${escNy(nyCountdown(d))}</div>`
    + `<div class="ny-wish">${escNy(NY_WISHES[nyDayIndex(d) % NY_WISHES.length])}</div>`;
  card.appendChild(box);
}
function escNy(s) { return String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }

function applyNewYear() {
  const on = nyEnabled();
  document.documentElement.classList.toggle('ny', on);
  if(on) nyStartSnow(); else nyStopSnow();
  renderNewYear();
}
function toggleNewYear() {
  const on = !nyEnabled();
  try { localStorage.setItem(NY_OFF_KEY, on ? '0' : '1'); } catch(e) {}
  applyNewYear();
  showToast(on ? t('ny.on') : t('ny.off'));
}

if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', applyNewYear);
else applyNewYear();
