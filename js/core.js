const SUPABASE_URL = 'https://omeomdkurvtvirhfkffu.supabase.co';
const SUPABASE_KEY = 'sb_publishable_h7pdCQTKnGIlIR9SaswShw_ur8eauw6';
const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

// Ставки за смену по должностям — менеджер/управляющий выбирает кнопкой в карточке сотрудника.
// Для должностей с аттестацией — два варианта: до (200 000) и после (250 000) сдачи.
const ATTESTATION_ROLES = ['Официант', 'Бармен', 'Кальянный мастер']; // ставка зависит от аттестации
const ATTESTATION_BASE = 200000;   // до сдачи
const ATTESTATION_PASSED = 250000; // после сдачи
const SALARY_PRESETS = {
  'Официант':                     [{ label: 'Не сдал меню', amount: 200000 }, { label: 'Сдал меню', amount: 250000 }],
  'Бармен':                       [{ label: 'До аттестации', amount: 200000 }, { label: 'После аттестации', amount: 250000 }],
  'Старший бармен':               [{ label: 'Ставка', amount: 300000 }],
  'Бар менеджер':                 [{ label: 'Ставка', amount: 350000 }],
  'Кальянный мастер':             [{ label: 'До аттестации', amount: 200000 }, { label: 'После аттестации', amount: 250000 }],
  'Старший кальянный мастер':     [{ label: 'Ставка', amount: 300000 }],
  'Шеф кальянной станции':        [{ label: 'Ставка', amount: 400000 }],
  'Повар':                        [{ label: 'Ставка', amount: 350000 }],
  'Су-шеф':                       [{ label: 'Ставка', amount: 400000 }],
};

// Оплата за конкретную смену с учётом должности, аттестации, вида смены и «один в графике».
// salary — базовая ставка сотрудника (стандартная 12-часовая смена). «Сдал аттестацию»
// выводим из ставки: ≥250 000 = сдал. Возвращает { amount, note }.
function computeShiftPay(role, salary, shiftStart, isAlone) {
  salary = Number(salary) || 0;
  const passed = salary >= ATTESTATION_PASSED;
  // Официанты: вечерняя смена с 18:00 короче (9 ч) и считается по часам — фикс. суммы
  if(role === 'Официант' && shiftStart === '18:00') {
    return { amount: passed ? 200000 : 150000, note: 'смена 18:00, по часам' };
  }
  // Бармен один в графике на день — +100 000
  if(role === 'Бармен' && isAlone) {
    return { amount: salary + 100000, note: 'один в баре, +100 000' };
  }
  return { amount: salary, note: '' };
}

// ===== ПРОЦЕНТЫ ОФИЦИАНТОВ =====
// Официант может заработать до 2% от своей личной выручки за неделю (БЕЗ кальяна).
// Четыре независимых блока по 0,5%, каждый либо получен целиком, либо сгорает:
//   fill       — наполняемость чека (блюд на чек, цифра из iiko)
//   service    — сервис, знание стандартов и меню (штрафные баллы + еженедельная аттестация)
//   discipline — дисциплина, опрятность, чек-листы, опоздания, бой посуды (штрафные баллы)
//   dessert    — десертов на чек (цифра из iiko)
// ЭТО единственное место, где меняются пороги.
const WAITER_BONUS = {
  maxPercent: 2,
  stepPercent: 0.5,
  dishesPerCheck: 3,        // блюд на чек — порог; ВРЕМЕННОЕ значение, уточняется
  dessertsPerCheck: 0.7,    // 70 десертов на 100 чеков
  attestationPass: 80,      // балл еженедельной аттестации из 100 (null = не проводилась, не штрафуем)
  servicePointsLimit: 2,    // штрафных баллов за неделю; больше — 0,5% сгорает
  disciplinePointsLimit: 4,   // 2 было почти гарантированным сгоранием: чек-листов 2-3 в день плюс опоздания
};
// Причины штрафных баллов (коды). Подписи — в i18n: bonus.reason.<код>.
const WAITER_POINT_REASONS = {
  service:    ['complaint','table','order','menu','standard'],
  discipline: ['checklist','look','dishware','effort','absence'],
};
const WAITER_BONUS_CATS = ['fill','service','discipline','dessert'];

// Понедельник недели, к которой относится дата (по кассовому дню).
function weekStartOf(dateStr) {
  const d = new Date(dateStr || businessToday());
  d.setDate(d.getDate() - (d.getDay() + 6) % 7); // 0=Вс → 6
  return ymdLocal(d);
}
function weekEndOf(weekStart) {
  const d = new Date(weekStart); d.setDate(d.getDate() + 6);
  return ymdLocal(d);
}
function addWeeks(weekStart, delta) { // не shiftWeek — это имя уже занято навигацией графика
  const d = new Date(weekStart); d.setDate(d.getDate() + 7 * delta);
  return ymdLocal(d);
}

// Расчёт недельного процента официанта. На входе — уже собранные показатели:
// { revenue, checks, dishes, desserts, attestation, servicePoints, disciplinePoints }
// Возвращает { cats:[{key, ok, value, target}], percent, amount }.
function computeWaiterBonus(s) {
  const c = WAITER_BONUS;
  const checks   = Number(s.checks) || 0;
  const perCheck = checks ? (Number(s.dishes) || 0) / checks : 0;
  const dessPer  = checks ? (Number(s.desserts) || 0) / checks : 0;
  const att      = (s.attestation === null || s.attestation === undefined || s.attestation === '') ? null : Number(s.attestation);
  const svcPts   = Number(s.servicePoints) || 0;
  const discPts  = Number(s.disciplinePoints) || 0;
  const EPS = 1e-9; // чтобы ровно 70 десертов на 100 чеков не срезалось на дробной погрешности
  // Нет выгрузки iiko за неделю — блок НЕ сгорает. Это недоработка тех, кто вносит
  // данные, а не официанта: наказывать его за это нельзя. Такой блок помечается
  // как «не оценено» и засчитывается, пока данные не появятся.
  const hasStats = (s.hasStats !== undefined) ? !!s.hasStats : checks > 0;
  const cats = [
    { key:'fill',       ok: !hasStats || perCheck >= c.dishesPerCheck - EPS, notRated: !hasStats,
                        value: perCheck, target: c.dishesPerCheck },
    // аттестацию учитываем, только если её проводили: не наказываем за бездействие администратора
    { key:'service',    ok: svcPts <= c.servicePointsLimit && (att === null || att >= c.attestationPass),
                        value: svcPts, target: c.servicePointsLimit, att },
    { key:'discipline', ok: discPts <= c.disciplinePointsLimit,          value: discPts,  target: c.disciplinePointsLimit },
    { key:'dessert',    ok: !hasStats || dessPer >= c.dessertsPerCheck - EPS, notRated: !hasStats,
                        value: dessPer, target: c.dessertsPerCheck },
  ];
  const percent = cats.filter(x => x.ok).length * c.stepPercent;
  return { cats, percent, amount: Math.round((Number(s.revenue) || 0) * percent / 100) };
}

// ===== СТАРШИЙ ЦЕХА =====
// Отдельного «системного» уровня для старших нет и не нужно: права даёт
// должность (employees.role) вместе с отделом. Старший — полный хозяин внутри
// своего цеха и никто за его пределами: ведёт график, правит карточки своих
// людей, пишет статьи в книгу своего цеха. Финансы, зарплаты, учётные записи и
// чужие отделы остаются руководству.
// Ключ — отдел, значение — должности, а НЕ системные роли.
// «Официанты» здесь намеренно нет: ими занимается руководство.
// Тот же список продублирован в базе (is_dept_lead, can_edit_schedule_of) —
// списки обязаны совпадать.
const DEPT_LEADS = {
  'Бармены':            ['Старший бармен', 'Бар менеджер', 'Шеф бармен'],
  'Повара':             ['Су-шеф', 'Шеф повар'],
  'Кальянные мастера':  ['Старший кальянный мастер', 'Шеф кальянной станции'],
};

// ===== Кто решает по заявкам сотрудника =====
// Отдельная лестница от DEPT_LEADS и вот почему: график и карточки своих людей
// ведут все старшие цеха, а решать по заявкам (опоздание, замена) — только шеф
// цеха. Кальянщиков решает исключительно управляющий, официантов — менеджер.
// Ключ — отдел заявки, значение — должности, которым это можно.
// Тот же список продублирован в базе (can_decide_request_of) — обязаны совпадать.
const REQUEST_APPROVERS = {
  'Бармены':            ['Шеф бармен'],
  'Повара':             ['Шеф повар'],
  'Официанты':          [],   // им хватает менеджера, отдельного шефа нет
  'Кальянные мастера':  [],   // намеренно пусто: только управляющий
};
// Может ли текущий пользователь решать по заявкам этого отдела
function canApproveDept(dept) {
  if(isAdmin()) return true;                            // управляющий — любой отдел
  if(isManager()) return dept === 'Официанты';          // менеджер — только зал
  const me = currentEmployee;
  if(!me || !dept || me.department !== dept) return false;
  return (REQUEST_APPROVERS[dept] || []).includes(me.role);
}
// Есть ли у него вообще право решать хоть по кому-то — нужно, чтобы решить,
// показывать ли раздел с заявками
function canApproveAny() {
  return isAdmin() || isManager() || Object.keys(REQUEST_APPROVERS).some(canApproveDept);
}

// Отдел, который ведёт текущий пользователь по должности (или null)
function myLeadDept() {
  const dept = currentEmployee?.department;
  if(!dept || isBoss()) return null;
  return (DEPT_LEADS[dept] || []).includes(currentEmployee.role) ? dept : null;
}
// Старший цеха — тот, у кого прав больше рядового, но меньше руководства
function isDeptLead() { return !canEditData() && !!myLeadDept(); }
// Можно ли вести этот отдел: руководство — любой, старший — только свой
function canLeadDept(dept) {
  if(canEditData()) return true;
  return !!dept && myLeadDept() === dept;
}
// Видит ли зарплату конкретного человека: руководство — всех, старший — своих.
// Ставка сотрудника цеха — часть управления цехом, чужие цеха по-прежнему закрыты.
function canSeeSalaryOf(dept) { return canSeeSalaryRole() || canLeadDept(dept); }
// Ставит задачи: руководство и владелец — кому угодно, старший цеха — своим.
// Раньше кнопка была только у admin/manager, и старший бармен не мог поручить
// работу своей же смене — приходилось просить менеджера. График и карточки
// людей он ведёт давно, задачи выпадали из этого набора без причины.
//
// BOSS остаётся наблюдателем во всём остальном — не правит данные, не
// отмечает выполнение, — но поручения раздаёт: это его прямая работа, а не
// редактирование чужих записей.
function canCreateTasks() { return canEditData() || isBoss() || isDeptLead(); }

// Карточка сотрудника текущего пользователя (должность и цех) — нужна для прав
// по должности. Заполняется при входе, чтобы не ходить в базу на каждый клик.
let currentEmployee = null;

// Цех текущего пользователя. Берём из уже загруженной карточки: цех за смену не
// меняется, а запрашивать его отдельно — лишний запрос на каждый вызов. В базу
// идём, только если карточка не доехала при входе, и результат запоминаем.
async function myDepartment() {
  if(currentEmployee?.department) return currentEmployee.department;
  if(!currentProfile?.employee_id) return null;
  const { data } = await sb.from('employees').select('id,name,role,department,salary,filials').eq('id', currentProfile.employee_id).single();
  if(data) currentEmployee = data;
  return data?.department || null;
}

// Может ли текущий пользователь править график этого отдела.
// С 12.11.2026 график ведут менеджеры и управляющий. Из старших цехов право
// оставлено поимённо (владелец, 15.11.2026) — только на свой цех. Тот же
// список в базе: таблица schedule_editors, функция can_write_schedule_of.
const SCHEDULE_EDITORS = { 44: 'Бармены', 154: 'Повара' };   // Доос Никита, Макаев Дамир
function canEditScheduleDept(dept) {
  if(canEditData()) return true;
  const id = currentEmployee?.id || currentProfile?.employee_id;
  return !!dept && SCHEDULE_EDITORS[id] === dept;
}

// Единый вид секции цеха для списков сотрудников (HR и админ-панель)
const DEPT_ICONS = { 'Менеджеры':'📋', 'Официанты':'🍽️', 'Бармены':'🍹', 'Кальянные мастера':'💨', 'Повара':'👨‍🍳', 'Без отдела':'👥' };
function deptSection(dept, count, innerHtml) {
  return `<div style="margin-bottom:14px;border:1px solid var(--border);border-radius:14px;overflow:hidden;background:var(--surface);box-shadow:0 1px 3px rgba(0,0,0,0.05)">
    <div style="display:flex;align-items:center;gap:8px;padding:11px 14px;background:linear-gradient(135deg,var(--surface-2),var(--surface));border-bottom:1px solid var(--border)">
      <span style="font-size:17px">${DEPT_ICONS[dept]||'👥'}</span>
      <span style="font-size:13px;font-weight:700;color:var(--text-primary);text-transform:uppercase;letter-spacing:0.5px">${escapeHtml(dept)}</span>
      <span style="margin-left:auto;font-size:12px;font-weight:700;color:#fff;background:var(--gold-dark);border-radius:20px;padding:2px 10px;min-width:22px;text-align:center">${count}</span>
    </div>
    <div style="padding:0 14px">${innerHtml}</div>
  </div>`;
}

// ===== Геолокация отметки прихода =====
// Снимали 06.08.2026 (на части андроидов местоположение не определялось),
// возвращали 21.11.2026 и откатили (APK без разрешения), вернули 16.12.2026 —
// вместо платной ИИ-проверки места. Проверка включается на филиал отдельно: пока
// управляющий не поставил точку в «Сотрудниках», отметка там идёт без гео.
// Расстояние между двумя точками в метрах (формула гаверсинуса)
function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000, toRad = x => x * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat/2)**2 + Math.cos(toRad(lat1))*Math.cos(toRad(lat2))*Math.sin(dLng/2)**2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}
// Текущая позиция телефона. Сначала точный GPS, не вышло за 10 с — грубая
// позиция по сети/Wi-Fi: в помещении GPS часто не ловит, а именно так
// в августе «на части андроидов местоположение не определялось».
function getGpsPositionOnce(opts) {
  return new Promise((resolve, reject) => {
    if(!navigator.geolocation) { reject(Object.assign(new Error('no-geo'), { code: 'nogeo' })); return; }
    navigator.geolocation.getCurrentPosition(
      pos => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy }),
      err => reject(err), opts);
  });
}
async function getGpsPosition() {
  try { return await getGpsPositionOnce({ enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }); }
  catch(e) {
    if(e && e.code === 1) throw e;     // доступ запрещён — второй заход не поможет
    return await getGpsPositionOnce({ enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 });
  }
}
// Сохранённая точка филиала (или null, если гео-проверка не настроена)
async function loadFilialGeo(filial) {
  try { const { data } = await sb.from('filial_geo').select('*').eq('filial', filial).maybeSingle(); return data || null; }
  catch(e) { return null; }
}

// Старая сборка APK (до 16.12.2026) — в ней нет разрешения на геолокацию, и
// определить место она не может в принципе. До GEO_OLD_APK_UNTIL такие телефоны
// отмечаются без гео (с подсказкой обновиться), потом — только после обновления.
// Признак: WebView («; wv)») и версия SlonApp ≤ 1.2.4 или её нет вовсе.
const GEO_OLD_APK_UNTIL = '2026-12-24';
const GEO_FIRST_APK = '1.2.5';
function isOldApkWithoutGeo() {
  const ua = navigator.userAgent || '';
  if(!/; wv\)/.test(ua)) return false;
  const m = ua.match(/SlonApp\/([\d.]+)/);
  if(!m) return true;
  const a = m[1].split('.').map(Number), b = GEO_FIRST_APK.split('.').map(Number);
  for(let i = 0; i < 3; i++) { if((a[i]||0) !== (b[i]||0)) return (a[i]||0) < (b[i]||0); }
  return false;
}

// Проверка, что сотрудник рядом с филиалом. → { ok, message?, soft? }
// Координаты сотрудника никуда не отправляются и не хранятся: сравнение идёт
// прямо на телефоне.
async function verifyCheckinLocation(filial) {
  const point = await loadFilialGeo(filial);
  if(!point) return { ok: true }; // точка не задана — гео-проверки нет
  let pos;
  try { pos = await getGpsPosition(); }
  catch(e) {
    if(isOldApkWithoutGeo() && ymdLocal(new Date()) < GEO_OLD_APK_UNTIL) return { ok: true, soft: t('att.geoOldApk') };
    if(isOldApkWithoutGeo()) return { ok: false, message: t('att.geoOldApkBlock') };
    return { ok: false, message: e && e.code === 1 ? t('att.geoDenied') : t('att.geoNeed') };
  }
  const dist = Math.round(haversineMeters(pos.lat, pos.lng, point.lat, point.lng));
  // Допуск = радиус + погрешность GPS (до 60 м), чтобы не блокировать из-за «гуляющего» сигнала
  const allowed = (point.radius_m||150) + Math.min(pos.accuracy||0, 60);
  if(dist > allowed) {
    return { ok: false, message: t('att.geoFar', { d: dist, f: getFilialName(filial), r: point.radius_m||150 }) };
  }
  return { ok: true };
}

// ===== Общий пикер сотрудников по цехам (для задач и чек-листов) =====
// Активные (невыполненные) задачи по сотруднику: имя → кол-во, по текущему филиалу
async function taskCountByName() {
  const map = {};
  try {
    const { data } = await sb.from('tasks').select('assigned_to_name,status').eq('filial', currentFilial);
    (data||[]).forEach(t => { if(t.status !== 'done' && t.assigned_to_name) map[t.assigned_to_name] = (map[t.assigned_to_name]||0)+1; });
  } catch(e) {}
  return map;
}
// HTML списка сотрудников карточками-цехами. onPickFn(name) — обработчик выбора ('' = все).
// countByName — необязательный счётчик (бейдж справа от имени).
function empDeptPickerHTML(emps, selectedName, onPickFn, countByName) {
  countByName = countByName || {};
  const DEPT_ORDER = ['Менеджеры','Официанты','Бармены','Кальянные мастера','Повара'];
  const groups = {};
  (emps||[]).forEach(e => { const d = e.department || 'Без отдела'; (groups[d]=groups[d]||[]).push(e); });
  const ordered = [...DEPT_ORDER.filter(d=>groups[d]), ...Object.keys(groups).filter(d=>!DEPT_ORDER.includes(d))];
  const cntBadge = name => {
    const c = countByName[name] || 0;
    return `<span title="активных задач" style="font-size:11px;font-weight:700;color:${c?'#fff':'var(--text-muted)'};background:${c?'var(--gold-dark)':'var(--surface-2)'};border:1px solid var(--border);border-radius:20px;padding:2px 8px;min-width:22px;text-align:center">${c}</span>`;
  };
  const row = e => {
    const active = selectedName === e.name;
    return `<div onclick="${onPickFn}('${escJsAttr(e.name)}')" style="display:flex;align-items:center;gap:10px;padding:10px 6px;border-bottom:1px solid var(--border);cursor:pointer">
      <div class="avatar ${getColor(e.name)}" style="width:32px;height:32px;font-size:11px">${escapeHtml(getInitials(e.name))}</div>
      <span style="font-size:14px;color:var(--text-primary);flex:1">${escapeHtml(e.name)}</span>
      ${cntBadge(e.name)}
      ${active?'<span style="color:var(--gold-dark);font-weight:700">✓</span>':''}
    </div>`;
  };
  const allActive = !selectedName;
  return `<div onclick="${onPickFn}('')" style="display:flex;align-items:center;gap:8px;padding:12px 14px;margin-bottom:14px;border:1px solid ${allActive?'var(--gold-dark)':'var(--border)'};border-radius:12px;background:${allActive?'var(--gold-light)':'var(--surface)'};cursor:pointer;font-size:14px;font-weight:600;color:var(--text-primary)">👥 Все сотрудники${allActive?'<span style="margin-left:auto;color:var(--gold-dark)">✓</span>':''}</div>`
    + ordered.map(dept => deptSection(dept, groups[dept].length, groups[dept].map(row).join(''))).join('');
}

// Отдельный клиент только для auth.signUp() при создании сотрудника из HR-панели.
// sb.auth.signUp() на ОСНОВНОМ клиенте молча подменяет активную сессию браузера
// на сессию только что созданного пользователя — из-за этого следующий запрос
// (создание профиля) уходит уже не от имени админа, а от имени нового сотрудника,
// у которого ещё нет профиля, и RLS его тихо блокирует. Одного persistSession:false
// недостаточно — без отдельного storageKey supabase-js всё равно синхронизирует
// состояние сессии между клиентами через общий ключ. Даём отдельный storageKey,
// чтобы sbAuthOnly был полностью независим от сессии в sb.
const sbAuthOnly = supabase.createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false, autoRefreshToken: false, storageKey: 'sb-auth-only-temp' } });

// Токен бота живёт ТОЛЬКО в секрете серверной функции send-telegram — на клиенте его быть не должно.
const TG_ADMIN_ID = '5872954642';

async function sendTelegram(chatId, text) {
  try {
    const body = JSON.stringify({ chat_id: String(chatId), text: String(text) });
    await fetch('https://omeomdkurvtvirhfkffu.supabase.co/functions/v1/send-telegram', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': SUPABASE_KEY
      },
      body
    });
  } catch(e) { console.error('TG error:', e); }
}

async function notifyAdmin(text) {
  await sendTelegram(TG_ADMIN_ID, text);
}

// Хочет ли получатель уведомления этого типа. Отсутствие ключа или true = включено; false = выкл.
// Настройки есть только у управляющих/владельца; у остальных всегда пусто = всё включено.
function _wantsNotif(prefs, type) {
  if(!type) return true;
  return !prefs || prefs[type] !== false;
}

// Уведомить руководство ФИЛИАЛА, где произошло событие: владельца, управляющих и
// менеджеров этого филиала. Раньше выбирались только профили с ролью admin, и
// менеджеры филиалов не получали ничего о своих людях.
// Кого считать руководством филиала, решает база (notify_chiefs) — это правило,
// а не оформление. Филиал по умолчанию текущий: событие всегда происходит там,
// где сейчас находится отправитель.
async function notifyAdminsAll(text, type, filial) {
  const sent = new Set();
  let ownerCovered = false;
  try {
    const { data } = await sb.rpc('notify_chiefs', { p_filial: filial === undefined ? currentFilial : filial });
    for(const p of (data||[])) {
      if(!p.telegram_id || sent.has(String(p.telegram_id)) || p.user_id === currentUser?.id) continue;
      if(String(p.telegram_id) === String(TG_ADMIN_ID)) ownerCovered = true;
      if(!_wantsNotif(p.notify_prefs, type)) continue;
      sent.add(String(p.telegram_id));
      await sendTelegram(p.telegram_id, text);
    }
  } catch(e) { console.error('notifyAdminsAll', e); }
  // Страховка: если чат владельца не привязан ни к одному профилю-админу — шлём напрямую
  if(!ownerCovered && TG_ADMIN_ID && !sent.has(String(TG_ADMIN_ID))) {
    try { await sendTelegram(TG_ADMIN_ID, text); } catch(e) {}
  }
}

// Экранирует спецсимволы, чтобы они не ломали HTML-разметку в Telegram-сообщении
function tgEscape(s) {
  return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

async function notifyEmployee(userId, text, type) {
  const { data } = await sb.from('profiles').select('telegram_id,notify_prefs').eq('user_id', userId).single();
  if(data?.telegram_id && _wantsNotif(data.notify_prefs, type)) await sendTelegram(data.telegram_id, text);
}

// Уведомить старших по цеху — всех, кто выше по должности в том же отделе (вверх по
// иерархии) И работает в филиале события. Без фильтра по филиалу чеховские старшие
// получали отметки Истикбола вперемешку со своими, а на самом филиале получателя не было.
// aboveLevel — порог уровня должности; уведомляем тех, у кого уровень строго выше.
async function notifyDeptSeniors(department, aboveLevel, text, type, filial) {
  try {
    if(!department) return;
    const { data: profs } = await sb.rpc('notify_dept_seniors', {
      p_dept: department,
      p_above: aboveLevel || 0,
      p_filial: filial === undefined ? currentFilial : filial,
    });
    for(const p of (profs||[])) {
      if(p.user_id && p.user_id !== currentUser?.id && p.telegram_id && _wantsNotif(p.notify_prefs, type)) {
        await sendTelegram(p.telegram_id, text);
      }
    }
  } catch(e) { console.error('notifyDeptSeniors', e); }
}

// Имя бота нужно клиенту, чтобы собрать ссылку-приглашение t.me/<бот>?start=<код>.
const TG_BOT = 'SlonShishaBot';

// Привязка Telegram в одно нажатие: берём разовый код и открываем им бота.
// Telegram передаёт код боту как «/start <код>», вебхук находит по нему аккаунт
// и записывает chat_id. Переписывать числовой ID руками больше не нужно.
async function linkTelegram() {
  const box = document.getElementById('tg-link-body');
  try {
    const { data: code, error } = await sb.rpc('tg_link_code_new');
    if(error) throw error;
    const url = `https://t.me/${TG_BOT}?start=${code}`;
    // Ссылку И открываем сами, И показываем кнопкой: открытие из асинхронного
    // кода может заблокировать браузер, а по кнопке человек нажмёт сам.
    if(box) {
      box.innerHTML = `<a href="${url}" target="_blank" rel="noopener" style="display:block;text-align:center;background:#229ED9;color:#fff;border-radius:10px;padding:12px;font-size:14px;font-weight:600;text-decoration:none">${t('home.tg.open')}</a>
        <div style="font-size:12px;color:#666;margin:8px 0">${t('home.tg.wait')}</div>
        <button onclick="checkTelegramLink()" style="width:100%;background:var(--surface-2);color:var(--text-primary);border:1px solid var(--border);border-radius:10px;padding:10px;font-size:13px;cursor:pointer">${t('home.tg.check')}</button>`;
    }
    window.open(url, '_blank');
  } catch(e) { showToast('Ошибка: ' + e.message); }
}

// Проверить, привязался ли чат. Перечитываем профиль: запись делает бот на
// сервере, и в открытой вкладке об этом никто не знает.
async function checkTelegramLink() {
  try {
    const { data } = await sb.from('profiles').select('telegram_id').eq('user_id', currentUser.id).single();
    if(data?.telegram_id) {
      if(currentProfile) currentProfile.telegram_id = data.telegram_id;
      showToast('✅ Telegram подключен!');
      loadHome();
    } else {
      showToast(t('home.tg.notYet'));
    }
  } catch(e) { showToast('Ошибка: ' + e.message); }
}

async function saveTelegramId() {
  const tgId = document.getElementById('tg-id-input').value.trim();
  if(!tgId || !/^\d+$/.test(tgId)) return showToast('Введите корректный числовой ID');
  try {
    const { error: rpcErr } = await sb.rpc('update_own_telegram_id', { new_telegram_id: tgId });
    if(rpcErr) throw rpcErr;
    currentProfile.telegram_id = tgId;
    showToast('✅ Telegram подключен!');
    await sendTelegram(tgId, '🐘 <b>Отлично!</b>\n\nТеперь ты будешь получать уведомления о новых задачах прямо здесь.');
    loadHome();
  } catch(e) { showToast('Ошибка: '+e.message); }
}

let currentUser = null;
let currentProfile = null;
let reportFile = null;

// ФИЛИАЛЫ
const FILIALS = [
  { id: 'istikbol', name: 'Истикбол' },
  { id: 'chekhov', name: 'Чехов' }
];
let currentFilial = localStorage.getItem('slon-filial') || FILIALS[0].id;

function getFilialName(id) { return FILIALS.find(f=>f.id===id)?.name || id; }

// День еженедельной аттестации — у каждого филиала свой (ISO: 1 = пн … 7 = вс).
// Чехов проходит тест в субботу, Истикбол — в воскресенье. ЭТО единственное
// место на клиенте, где меняется день; в базе тот же список — quiz_weekday().
const QUIZ_WEEKDAY = { chekhov: 6, istikbol: 7 };
function quizWeekdayOf(filial) { return QUIZ_WEEKDAY[filial || currentFilial] || 6; }
// Официант привязан к своему филиалу карточкой — база берёт filials[1], берём тот же
function myQuizWeekday() { return quizWeekdayOf(currentEmployee?.filials?.[0] || currentFilial); }
// Сегодня день аттестации филиала? ISO-номер дня: у Date вс = 0, у нас 7.
function isQuizDay(ymd, weekday) {
  return (new Date(ymd).getDay() || 7) === (weekday || myQuizWeekday());
}

// Филиалы, доступные текущему пользователю.
//
// До 16.08.2026 весь состав, кроме управляющих, был приколочен к пилотному
// Чехову одной константой. С запуском Истикбола так больше нельзя: филиалов
// работает два, и человек должен видеть тот, где он работает, а не тот, что
// выбрали за него. Теперь филиал берётся из карточки сотрудника (employees.
// filials), и это же защищает от чужой смены: официант Чехова не отметится в
// Истикболе, потому что просто не сможет туда переключиться.
//
// Руководство видит оба — им нужен и обзор, и правка по обоим. Пустая карточка
// (аккаунт без сотрудника) тоже видит оба: иначе новый человек остался бы
// вообще без филиала и без данных.
function myFilials() {
  if(canSeeAdminPanel()) return FILIALS;
  const mine = currentEmployee?.filials;
  if(!mine || !mine.length) return FILIALS;
  const list = FILIALS.filter(f => mine.includes(f.id));
  return list.length ? list : FILIALS;
}

// ===== EXIF-ориентация фото =====
// Телефон не поворачивает пиксели, а пишет в EXIF «показывать повёрнутым/зеркальным».
// canvas.toBlob() EXIF НЕ сохраняет, поэтому при пересжатии ориентацию надо применить
// к пикселям. Беда в том, что браузеры ведут себя по-разному: Chromium разворачивает
// сам (и делать это ещё раз нельзя — получится двойной поворот), а Android WebView и
// Samsung Internet отдают сырые пиксели — именно там фото приходило зеркальным.
// Поэтому один раз проверяем поведение браузера эталонным снимком и доворачиваем
// только если он этого не сделал.

// Эталон 8×8: в пикселях слева КРАСНЫЙ, справа синий, в EXIF — «зеркалить».
// Значит, при верной обработке слева должен оказаться СИНИЙ.
const EXIF_PROBE_JPEG = '/9j/4QAiRXhpZgAASUkqAAgAAAABABIBAwABAAAAAgAAAAAAAAD/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAYEAEAAwEAAAAAAAAAAAAAAAAAB0WDwv/EABUBAQEAAAAAAAAAAAAAAAAAAAYI/8QAHBEAAAYDAAAAAAAAAAAAAAAAAAMFBzeDCLO0/9oADAMBAAIRAxEAPwCNpVq9+AFw43RgmXdBoVv9IijToKH/2Q==';

let _exifAutoPromise = null;
// true — браузер применяет EXIF сам, доворачивать не нужно.
// При любой неудаче проверки возвращаем true: лучше оставить как есть, чем рискнуть
// перевернуть дважды там, где и так всё работало.
function browserAppliesExif() {
  if(_exifAutoPromise) return _exifAutoPromise;
  _exifAutoPromise = (async () => {
    try {
      const res = await fetch('data:image/jpeg;base64,' + EXIF_PROBE_JPEG);
      const src = await loadOrientedImage(await res.blob());
      const c = document.createElement('canvas');
      c.width = src.width; c.height = src.height;
      const cx = c.getContext('2d');
      cx.drawImage(src, 0, 0);
      const p = cx.getImageData(1, 4, 1, 1).data;
      if(typeof src.close === 'function') src.close();
      return p[2] > p[0]; // слева синий = браузер развернул
    } catch(e) { return true; }
  })();
  return _exifAutoPromise;
}

// Ориентация из EXIF (1..8) или null. Читаем только начало файла — там APP1.
async function readExifOrientation(file) {
  try {
    const v = new DataView(await file.slice(0, 256 * 1024).arrayBuffer());
    if(v.byteLength < 4 || v.getUint16(0) !== 0xFFD8) return null; // не JPEG
    let off = 2;
    while(off + 4 <= v.byteLength) {
      const marker = v.getUint16(off);
      if((marker & 0xFF00) !== 0xFF00) break;
      const size = v.getUint16(off + 2);
      if(marker === 0xFFE1) {
        const start = off + 4;
        if(start + 14 > v.byteLength || v.getUint32(start) !== 0x45786966) return null; // не 'Exif'
        const tiff = start + 6;
        const little = v.getUint16(tiff) === 0x4949;
        const ifd = tiff + v.getUint32(tiff + 4, little);
        const count = v.getUint16(ifd, little);
        for(let i = 0; i < count; i++) {
          const e = ifd + 2 + i * 12;
          if(e + 12 > v.byteLength) break;
          if(v.getUint16(e, little) === 0x0112) return v.getUint16(e + 8, little);
        }
        return null;
      }
      off += 2 + size;
    }
  } catch(e) {}
  return null;
}

// Разворот холста под ориентацию. Для 5..8 стороны меняются местами.
function orientationSwapsSides(o) { return o >= 5 && o <= 8; }
function applyOrientationTransform(ctx, o, w, h) {
  switch(o) {
    case 2: ctx.translate(w, 0); ctx.scale(-1, 1); break;
    case 3: ctx.translate(w, h); ctx.rotate(Math.PI); break;
    case 4: ctx.translate(0, h); ctx.scale(1, -1); break;
    case 5: ctx.rotate(0.5 * Math.PI); ctx.scale(1, -1); break;
    case 6: ctx.rotate(0.5 * Math.PI); ctx.translate(0, -h); break;
    case 7: ctx.rotate(0.5 * Math.PI); ctx.translate(w, -h); ctx.scale(-1, 1); break;
    case 8: ctx.rotate(-0.5 * Math.PI); ctx.translate(-w, 0); break;
  }
}

// Картинка с УЖЕ применённой EXIF-ориентацией.
// Телефон не поворачивает пиксели, а пишет в EXIF «показывать повёрнутым/зеркальным».
// canvas.toBlob() EXIF не сохраняет, поэтому если отрисовать сырые пиксели, снимок
// после отправки уезжает боком или зеркалится — с чем и столкнулись на фото Z-отчёта.
// createImageBitmap с imageOrientation:'from-image' отдаёт пиксели уже развёрнутыми,
// так что двойного поворота не будет. Где его нет — откатываемся на <img>, ему
// современные браузеры применяют ориентацию сами.
async function loadOrientedImage(file) {
  if(typeof createImageBitmap === 'function') {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch(e) { /* старый браузер или неподдерживаемый формат — идём запасным путём */ }
  }
  // Ссылка на blob, а не data:-строка: base64 трёхмегабайтного снимка — это
  // ещё четыре мегабайта строки в памяти поверх самого снимка.
  const url = URL.createObjectURL(file);
  try {
    return await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = rej;
      i.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Сжатие изображения перед загрузкой (экономит место в облаке и ускоряет отправку).
// Видео не трогаем — их сжать в браузере надёжно нельзя. Возвращает File.
async function compressImage(file, maxSide = 1280, quality = 0.7) {
  // Только изображения; видео и прочее возвращаем как есть
  if(!file || !file.type || !file.type.startsWith('image/')) return file;
  // gif не трогаем (потеряется анимация)
  if(file.type === 'image/gif') return file;
  // На слабом Android сжатие не срабатывало вовсе: снимки уходили оригиналами
  // по 3 МБ, и один бармен занимал ими пятую часть бесплатного хранилища.
  // Раскодированный 12-мегапиксельный снимок — это ~50 МБ памяти, и когда её
  // не хватает, браузер молча отдаёт пустой результат.
  //
  // Поэтому ПЕРВЫМ идёт лёгкий путь: раскодировать сразу уменьшенным, памяти
  // нужно в десятки раз меньше. Полное раскодирование осталось запасным — оно
  // и есть тот самый отказ. Порядок важен не только из-за памяти: снимок из
  // камеры в Android WebView приходит файлом, который читается один раз, и
  // после провалившейся тяжёлой попытки читать уже нечего — вторая попытка
  // падала следом, сколько бы её ни улучшали.
  //
  // Лёгкий путь пробуем дважды: в пачке у того же бармена (01.11.2026) снимок
  // проваливался за полсекунды, а следующий через десяток секунд сжимался —
  // память освобождается не сразу, и пауза даёт ей вернуться.
  //
  // 02.11.2026 у него же провалились все три попытки на всех десяти снимках —
  // при том что сам файл потом прекрасно уходил на сервер. Поэтому файл
  // сначала целиком читаем в память: снимок из камеры в WebView — это ссылка
  // на чужой content://, и раскодировщик читает её не так, как отправка.
  // А что именно сломалось, запоминаем в compressImage.lastFail: вызывающий
  // кладёт это рядом со ссылкой на снимок, и причину видно в базе.
  compressImage.lastFail = '';
  const fails = [];
  let src = file;
  try {
    src = new File([await file.arrayBuffer()], file.name || 'photo.jpg', { type: file.type });
  } catch(e) {
    fails.push('read:' + compressFailName(e));
    // 06.11.2026, прочитав raw: у него отказывает именно чтение файла
    // (NotReadableError), а за ним и все попытки раскодировать — они читают
    // тот же файл тем же путём. Отказ привязан к снимку: 30.10 одни и те же
    // восемь снимков ушли оригиналами дважды. Но отправка файла проходит —
    // сеть читает его иначе. Поэтому прогоняем снимок через сервер туда и
    // обратно (photo-echo) и сжимаем уже то, что вернулось.
    const back = await echoFileThroughServer(file);
    if(back.file) { src = back.file; fails.push('echo:ok'); }
    else fails.push('echo:' + back.err);
  }
  const tries = [[true, 0], [true, 1500], [false, 400]];
  for(const [light, wait] of tries) {
    if(wait) await new Promise(r => setTimeout(r, wait));
    try {
      const out = await compressImageOnce(src, maxSide, quality, light, fails);
      if(out) return out.size < file.size ? out : file;
      fails.push((light ? 'L' : 'H') + ':null');
    } catch(e) {
      fails.push((light ? 'L' : 'H') + ':' + compressFailName(e));
      console.warn('compressImage failed' + (light ? ', retrying' : ''), e);
    }
  }
  compressImage.lastFail = (fails.join(' ') + ' ' + file.size + 'b ' + (file.type || '?')).slice(0, 300);
  return file;
}

// Отправить снимок на photo-echo и получить его назад байтами в памяти.
// Именно FormData, как у загрузки в хранилище: так браузер кладёт файл в
// запрос сетевым путём, который у этого телефона работает. { file } или { err }.
async function echoFileThroughServer(file) {
  try {
    const { data } = await sb.auth.getSession();
    const token = data?.session?.access_token;
    if(!token) return { err: 'nosession' };
    const form = new FormData();
    form.append('file', file, file.name || 'photo.jpg');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60000);   // 3 МБ по мобильному туда и обратно
    try {
      const res = await fetch(SUPABASE_URL + '/functions/v1/photo-echo', {
        method: 'POST',
        headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + token },
        body: form,
        signal: ctrl.signal,
      });
      if(!res.ok) return { err: 'http' + res.status };
      const blob = await res.blob();
      if(!blob.size) return { err: 'empty' };
      return { file: new File([blob], file.name || 'photo.jpg', { type: file.type }) };
    } finally { clearTimeout(timer); }
  } catch(e) { return { err: compressFailName(e).slice(0, 40) }; }
}

function compressFailName(e) {
  if(!e) return '?';
  if(e instanceof Event) return 'event-' + e.type;   // onerror у <img> отдаёт событие, не ошибку
  return ((e.name || 'Error') + (e.message ? '-' + e.message : '')).slice(0, 80);
}

// Превью выбранных снимков — маленькими картинками, а не самими файлами.
// <img> с оригиналом раскодирует все 12 мегапикселей, даже если показан
// квадратиком 90 px: десять превью держали в памяти сотни мегабайт, и на
// сжатие её уже не оставалось. Так у бармена с vivo Y35 (01.11.2026) из
// пачки в десять снимков сжимались два-три, остальные уходили по 3 МБ.
const mediaThumbs = new WeakMap();

async function mediaThumbUrl(file) {
  if(mediaThumbs.has(file)) return mediaThumbs.get(file);
  let url = null;
  if(file.type && file.type.startsWith('image/')) {
    try {
      const small = await compressImageOnce(file, 180, 0.7, true);
      if(small) url = URL.createObjectURL(small);
    } catch(e) { /* без превью — не страшно, покажем значок */ }
  } else {
    url = URL.createObjectURL(file);   // видео: браузер берёт один кадр
  }
  mediaThumbs.set(file, url);
  return url;
}

// Рисует квадратики сразу, картинки дописывает по одной — по очереди, чтобы
// не раскодировать все снимки разом.
async function renderMediaThumbs(container, files) {
  const token = (container._thumbToken || 0) + 1;
  container._thumbToken = token;
  const box = 'width:90px;height:90px;border-radius:10px;object-fit:cover;background:rgba(127,127,127,.15)';
  const wrap = document.createElement('div');
  wrap.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px';
  const cells = files.map(f => {
    const el = document.createElement(f.type && f.type.startsWith('video') ? 'video' : 'img');
    el.style.cssText = box;
    wrap.appendChild(el);
    return el;
  });
  container.prepend(wrap);
  for(let i = 0; i < files.length; i++) {
    const url = await mediaThumbUrl(files[i]);
    if(container._thumbToken !== token) return;   // список уже перерисовали
    if(url) cells[i].src = url;
    else cells[i].alt = '🖼';
  }
}

// Одна попытка сжатия. null — браузер не смог (обычно не хватило памяти).
// light — раскодировать сразу уменьшенным: памяти нужно в десятки раз меньше.
async function compressImageOnce(file, maxSide, quality, light, fails) {
  let src = null;
  if(light && typeof createImageBitmap === 'function') {
    // Сторону заранее не знаем, поэтому уменьшаем по ширине; вертикальный кадр
    // выйдет чуть выше maxSide и дожмётся на холсте ниже.
    try { src = await createImageBitmap(file, { imageOrientation: 'from-image', resizeWidth: maxSide, resizeQuality: 'medium' }); }
    catch(e) { src = null; if(fails) fails.push('bmp:' + compressFailName(e)); }
  }
  if(!src) src = await loadOrientedImage(file);
  const canvas = document.createElement('canvas');
  try {
    // Доворачиваем сами ТОЛЬКО если браузер этого не сделал — иначе двойной поворот
    const auto = await browserAppliesExif();
    const o = auto ? 1 : ((await readExifOrientation(file)) || 1);

    let { width, height } = src;
    if(width > maxSide || height > maxSide) {
      if(width >= height) { height = Math.round(height * maxSide / width); width = maxSide; }
      else { width = Math.round(width * maxSide / height); height = maxSide; }
    }
    const swap = orientationSwapsSides(o);
    canvas.width = swap ? height : width;
    canvas.height = swap ? width : height;
    const ctx = canvas.getContext('2d');
    if(!ctx) { if(fails) fails.push('ctx:null'); return null; }
    if(o > 1) applyOrientationTransform(ctx, o, width, height);
    ctx.drawImage(src, 0, 0, width, height);
    const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', quality));
    if(!blob) { if(fails) fails.push('toBlob:null ' + canvas.width + 'x' + canvas.height); return null; }
    const newName = (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg';
    return new File([blob], newName, { type: 'image/jpeg' });
  } finally {
    // Память отдаём сразу, не дожидаясь сборщика мусора: иначе следующий снимок
    // из пачки раскодируется, пока предыдущий ещё занимает место
    if(src && typeof src.close === 'function') src.close();
    canvas.width = canvas.height = 0;
  }
}

// ===== РОЛИ И ПРАВА =====
// employee — сотрудник (своё), manager — менеджер (всё кроме финансов и админки, но зарплаты видит),
// admin — управляющий (всё), boss — владелец (видит всё как admin, но только чтение)
function currentRole() { return currentProfile?.role || 'employee'; }
function isBoss() { return currentRole() === 'boss'; }
function isAdmin() { return currentRole() === 'admin'; }
function isManager() { return currentRole() === 'manager'; }
// Может ли реально что-то менять (BOSS — нет, только смотрит)
function canEditData() { const r = currentRole(); return r === 'admin' || r === 'manager'; }
// Видит финансы (доходы/расходы): менеджер, управляющий, владелец (дашборд — отдельно, без менеджера)
// Финансы временно выключены (28.09.2026, решение владельца): раздел
// «Финансы», карточка выручки на главной и денежные блоки дашборда скрыты.
// Ничего не удалено — ни экран, ни данные, ни записи в таблице finances:
// поднять обратно значит вернуть здесь true.
//
// Зарплат это НЕ касается. Ведомость, ставки, премии и штрафы живут на
// своих правах (canSeeSalaryRole) и остались как были.
const FINANCE_ENABLED = false;

function canSeeFinance() {
  if(!FINANCE_ENABLED) return false;
  const r = currentRole(); return r === 'admin' || r === 'manager' || r === 'boss';
}
// Видит зарплаты: менеджер, управляющий, владелец
function canSeeSalaryRole() { const r = currentRole(); return r === 'manager' || r === 'admin' || r === 'boss'; }
// Видит дашборд/финансовую сводку: управляющий и владелец (менеджер — нет)
function canSeeAdminPanel() { const r = currentRole(); return r === 'admin' || r === 'boss'; }
// Может открыть админ-панель (Сотрудники/Задачи/История/Чек-листы): + менеджер.
// Менеджер = как управляющий, но без финансов и дашборда.
function canOpenAdminPanel() { const r = currentRole(); return r === 'admin' || r === 'manager' || r === 'boss'; }
// Полные права над сотрудником (удаление, смена пароля, смена роли) — только управляющий
function canManageStaffFully() { return currentRole() === 'admin'; }

function renderFilialSwitcher() {
  const el = document.getElementById('filial-switcher');
  if(!el) return;
  const list = myFilials();
  // Один филиал — переключать нечего, полоска только занимала бы место
  if(list.length < 2) { el.style.display = 'none'; return; }
  el.style.display = 'flex';
  el.innerHTML = list.map(f=>`<button class="filial-tab ${f.id===currentFilial?'active':''}" onclick="switchFilial('${f.id}')">${f.name}</button>`).join('');
}

function switchFilial(id) {
  if(id === currentFilial) return;
  // Чужой филиал не открываем даже по прямому вызову: там чужой график, и
  // отметка прихода ушла бы не в то заведение
  if(!myFilials().some(f => f.id === id)) return;
  currentFilial = id;
  localStorage.setItem('slon-filial', id);
  renderFilialSwitcher();
  showToast('📍 Филиал: ' + getFilialName(id));
  // Обновим текущий экран под новый филиал
  if(document.getElementById('screen-home')?.classList.contains('active') && typeof loadHome === 'function') loadHome();
  if(document.getElementById('screen-schedule')?.classList.contains('active') && typeof loadSchedule === 'function') loadSchedule();
  if(document.getElementById('screen-tasks')?.classList.contains('active') && typeof loadTasks === 'function') loadTasks();
  if(document.getElementById('screen-checklist')?.classList.contains('active') && typeof initChecklistScreen === 'function') initChecklistScreen();
  if(document.getElementById('screen-finance')?.classList.contains('active') && typeof loadFinance === 'function') loadFinance();
  if(document.getElementById('screen-hr')?.classList.contains('active') && typeof loadHR === 'function') loadHR();
  if(document.getElementById('screen-supply')?.classList.contains('active') && typeof loadSupply === 'function') loadSupply();
  if(document.getElementById('screen-dishware')?.classList.contains('active') && typeof loadDishware === 'function') loadDishware();
  if(document.getElementById('screen-stoplist')?.classList.contains('active') && typeof loadStopList === 'function') loadStopList();
  if(document.getElementById('screen-bonus')?.classList.contains('active') && typeof loadBonus === 'function') { bonusData = null; loadBonus(); }
  if(document.getElementById('screen-crm')?.classList.contains('active') && typeof loadCRM === 'function') loadCRM();
  if(document.getElementById('screen-reviews')?.classList.contains('active') && typeof loadReviews === 'function') loadReviews();
  if(document.getElementById('screen-feed')?.classList.contains('active') && typeof loadFeed === 'function') loadFeed();
  if(document.getElementById('screen-calendar')?.classList.contains('active') && typeof loadCalendar === 'function') loadCalendar();
  if(document.getElementById('screen-admin')?.classList.contains('active')) {
    if(currentAdminTab==='tasks' && typeof loadAdminTasks === 'function') loadAdminTasks(taskFilters||{});
  }
}

const colors = ['av-purple','av-teal','av-coral','av-amber'];
function getColor(s) { if(!s) return colors[0]; let h=0; for(let c of s) h+=c.charCodeAt(0); return colors[h%4]; }
function getInitials(n) { if(!n) return '?'; return n.split(' ').map(w=>w[0]).join('').slice(0,2).toUpperCase(); }
// Имя из ФИО (сотрудников заводят как "Фамилия Имя Отчество") — берём второе слово; если слово одно, его же
function firstName(full) { const p = String(full||'').trim().split(/\s+/); return p.length>=2 ? p[1] : (p[0]||''); }
function formatNum(n) { return Number(n).toLocaleString('ru-RU'); }
// Сумма со знаком: доплата и вычет должны различаться с одного взгляда,
// поэтому минус ставим явно, а не полагаемся на цвет.
function signedNum(n) {
  const v = Number(n) || 0;
  return (v < 0 ? '−' : '+') + formatNum(Math.abs(v));
}

// Единый формат даты: "2026-01-15" → "15 янв". Пустое/битое — как есть.
function fmtDateShort(d, opts) {
  if(!d) return '';
  try {
    const dt = new Date(d);
    if(isNaN(dt)) return d;
    return fmtLocale(dt, opts || {day:'numeric', month:'short'});
  } catch(e) { return d; }
}
// Локальная дата в формате YYYY-MM-DD. Берём компоненты по местному времени телефона,
// а НЕ через toISOString() — иначе на UTC+5 (наша зона) дата после полуночи и до 5 утра,
// а также границы месяца (new Date(y,m,1/0)) уезжают на день назад.
// Одна значимая смена на день из нескольких строк графика.
//
// Строк на день у человека может быть две: рабочая смена в одном филиале и
// выходной в другом — так график показывает его на обеих вкладках, и на чужой
// видно, что сегодня он не здесь. Значимая строка — рабочая, где бы она ни
// была: главный экран и отметка прихода не должны зависеть от того, какая
// строка пришла из базы первой.
function pickDayShift(rows) {
  const list = rows || [];
  return list.find(s => !s.is_day_off && s.filial === currentFilial)
      || list.find(s => !s.is_day_off)
      || list.find(s => s.filial === currentFilial)
      || list[0] || null;
}

// То же для списка за несколько дней: по одной строке на дату, по возрастанию.
function dedupeShiftsByDate(rows) {
  const byDate = {};
  (rows || []).forEach(s => { (byDate[s.date] = byDate[s.date] || []).push(s); });
  return Object.keys(byDate).sort().map(d => pickDayShift(byDate[d]));
}

function ymdLocal(d) {
  d = d ? new Date(d) : new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
function today() { return ymdLocal(); }

// «Кассовый день»: смена идёт с 12:00 до ~03:00 следующего дня, поэтому касса,
// закрытая ночью, относится к дню НАЧАЛА смены. Всё, что до 8:00 утра (по местному
// времени телефона) — это ещё вчерашний кассовый день. Дальше — сегодняшний.
const BUSINESS_DAY_CUTOFF_HOUR = 8;
function businessToday() {
  const d = new Date();
  if(d.getHours() < BUSINESS_DAY_CUTOFF_HOUR) d.setDate(d.getDate() - 1);
  return ymdLocal(d);
}

// THEME
function initTheme() {
  const saved = localStorage.getItem('slon-theme');
  const theme = saved || 'light';
  document.documentElement.setAttribute('data-theme', theme);
  updateThemeIcon(theme);
}
function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme');
  const next = current === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('slon-theme', next);
  updateThemeIcon(next);
}
function updateThemeIcon(theme) {
  const btn = document.getElementById('theme-toggle-btn');
  if(btn) btn.textContent = theme === 'dark' ? '☀️' : '🌙';
}
initTheme();

function showToast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.classList.add('show');
  setTimeout(()=>t.classList.remove('show'), 2500);
}
function openModal(id) { document.getElementById(id).classList.add('open'); }
// Видео в закрытом окне иначе продолжает играть — звук идёт из ниоткуда
function closeModal(id) {
  const el = document.getElementById(id);
  el.classList.remove('open');
  el.querySelectorAll('video').forEach(v => { try { v.pause(); } catch(e) {} });
}

// ===== Почему ИИ не ответил =====
// Коды приходят одинаковые от всех трёх функций (read-receipt, read-hookah,
// ask-slon). Раньше каждая беда выглядела как «не удалось распознать», и на
// кончившихся деньгах люди переснимали фото по десять раз. Тексты держим в
// одном месте: экранов три, а причины у них общие.
const AI_ERROR_KEYS = {
  no_credit: 'ai.noCredit', no_key: 'ai.noKey', bad_key: 'ai.noKey',
  rate_limit: 'ai.busy', truncated: 'ai.truncated', refusal: 'ai.refusal',
};
function aiErrorText(code, fallbackKey) {
  return t(AI_ERROR_KEYS[code] || fallbackKey);
}

// ===== Медиа, которого больше нет =====
// Фото и видео живут две недели: ночная уборка (edge-функция cleanup-media)
// удаляет файлы, а ссылки на них в записях остаются — по ним видно, что отчёт
// человек присылал. Значит, на любом экране может встретиться картинка, файла
// под которой уже нет, и «сломанный лист» вместо неё читается как поломка
// приложения.
//
// Ловим ошибку загрузки один раз на весь документ: событие error не всплывает,
// зато перехватывается на стадии захвата. Это надёжнее, чем onerror в каждом
// из трёх десятков мест, где рисуется медиа, — там его забудут поставить.
function mediaGoneBox(el) {
  const full = !!el.closest('#view-report-content');   // полноэкранный просмотр
  const box = document.createElement('div');
  box.className = 'media-gone';
  box.title = t('media.expired');
  box.textContent = full ? t('media.expired') : '🗄️';
  box.style.cssText = 'display:flex;align-items:center;justify-content:center;text-align:center;'
    + 'background:var(--surface-2);color:var(--text-muted);border-radius:10px;line-height:1.5;'
    + (full ? 'font-size:13px;padding:24px 16px;' : 'font-size:22px;');
  // Занимаем место исходной картинки, иначе вёрстка вокруг прыгает
  ['width','height','maxWidth','maxHeight','aspectRatio','margin','objectFit'].forEach(k => {
    if(el.style[k]) box.style[k] = el.style[k];
  });
  if(!full && !el.style.height) box.style.minHeight = '74px';
  return box;
}
document.addEventListener('error', e => {
  const el = e.target;
  if(!el || (el.tagName !== 'IMG' && el.tagName !== 'VIDEO')) return;
  // Только файлы из хранилища: иконки приложения и предпросмотр только что
  // выбранного файла (blob:) к сроку хранения отношения не имеют
  if(!String(el.src || '').includes('/storage/v1/object/')) return;
  el.replaceWith(mediaGoneBox(el));
}, true);

// Красивое подтверждение вместо нативного confirm(). Возвращает Promise<boolean>.
// opts: { title, okText, danger:false — некрасная (золотая) кнопка }
let _confirmResolve = null;
function confirmDialog(message, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    _confirmResolve = resolve;
    document.getElementById('confirm-title').textContent = opts.title || 'Подтвердите действие';
    document.getElementById('confirm-message').textContent = message || '';
    const ok = document.getElementById('confirm-ok');
    ok.textContent = opts.okText || 'Удалить';
    ok.style.background = opts.danger === false ? 'var(--gold-dark)' : '#A32D2D';
    openModal('modal-confirm');
  });
}
function _confirmClose(result) {
  closeModal('modal-confirm');
  const r = _confirmResolve; _confirmResolve = null;
  if(r) r(result);
}
document.querySelectorAll('.modal-overlay').forEach(o=>{
  o.addEventListener('click', e=>{ if(e.target===o) o.classList.remove('open'); });
});

// Риппл-эффект от нажатия на кнопки (чисто визуальный, ни на что не влияет)
document.addEventListener('click', (e) => {
  const el = e.target.closest('.btn, .fab, .report-btn, .nav-btn, .more-menu-item');
  if(!el) return;
  const rect = el.getBoundingClientRect();
  const size = Math.max(rect.width, rect.height);
  const ripple = document.createElement('span');
  ripple.className = 'ripple';
  ripple.style.width = ripple.style.height = size + 'px';
  ripple.style.left = (e.clientX - rect.left - size/2) + 'px';
  ripple.style.top = (e.clientY - rect.top - size/2) + 'px';
  el.appendChild(ripple);
  setTimeout(() => ripple.remove(), 650);
});

// Сбой связи, а не отказ сервера. Признаки: браузер офлайн; ошибка вообще без
// HTTP-статуса (запрос не дошёл); 5xx; supabase-js помечает такие как
// AuthRetryableFetchError; либо характерный текст fetch/network.
function isNetworkError(error) {
  if(!error) return false;
  if(typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  if(error.name === 'AuthRetryableFetchError' || error.name === 'TypeError') return true;
  const status = Number(error.status);
  if(!status || status === 0) return true;
  if(status >= 500) return true;
  return /failed to fetch|networkerror|load failed|network request failed|timeout|ecconn|aborted/i.test(error.message || '');
}

// Проверка связи с экрана входа. Нужна, когда «не заходит» у одного человека:
// показывает, интернет ли отсутствует вообще или доступен только сам сайт, а до
// базы телефон не доходит (так выглядит ограниченный тариф, прокси или блокировка).
// Результат сотрудник просто присылает скриншотом.
async function probeUrl(url, timeoutMs = 8000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
    return { ok: res.ok, status: res.status, ms: Date.now() - started };
  } catch(e) {
    return { ok: false, status: 0, ms: Date.now() - started, aborted: ctl.signal.aborted, message: e.message || String(e) };
  } finally { clearTimeout(timer); }
}

async function runLoginDiagnostics() {
  const box = document.getElementById('login-diag');
  if(!box) return;
  box.innerHTML = t('login.diagRunning');
  const line = (label, r) => {
    const good = r.ok;
    const what = r.ok ? t('login.diagOk',{ms:r.ms})
      : r.aborted ? t('login.diagTimeout')
      : r.status ? t('login.diagStatus',{s:r.status})
      : t('login.diagNoReach');
    return `<div style="color:${good?'#3B6D11':'#A32D2D'}">${good?'✅':'❌'} ${label}: ${what}</div>`;
  };

  const online = (typeof navigator !== 'undefined') ? navigator.onLine !== false : true;
  // 1) свой сайт — работает ли интернет вообще; 2) база — доходит ли до неё телефон
  const site = await probeUrl(location.origin + '/manifest.json?ping=' + Date.now());
  const api  = await probeUrl(SUPABASE_URL + '/auth/v1/health?ping=' + Date.now());

  let verdict;
  if(!site.ok && !api.ok) verdict = t('login.diagVerdictNoNet');
  else if(site.ok && !api.ok) verdict = t('login.diagVerdictBlocked');
  else if(api.ok) verdict = t('login.diagVerdictOk');

  box.innerHTML =
    `<div style="color:${online?'var(--text-muted)':'#A32D2D'}">${online?'✅':'❌'} ${t('login.diagOnline')}</div>`
    + line(t('login.diagSite'), site)
    + line(t('login.diagApi'), api)
    + `<div style="margin-top:8px;color:var(--text-primary);font-weight:600">${verdict}</div>`;
}

async function doLogin() {
  let login = document.getElementById('login-email').value.trim();
  const pass = document.getElementById('login-password').value;
  document.getElementById('login-error').textContent = '';
  const email = login.includes('@') ? login : login + '@slon.uz';
  const errEl = document.getElementById('login-error');
  let data, error;
  try {
    ({ data, error } = await sb.auth.signInWithPassword({ email, password: pass }));
  } catch(e) { error = e; }
  if(error) {
    // Раньше на ЛЮБУЮ ошибку показывали «неверный логин или пароль» — и человек
    // на мобильном интернете перебирал пароли, хотя до сервера просто не доходило.
    console.error('login failed', error);
    const netErr = isNetworkError(error);
    errEl.textContent = netErr ? t('login.errNetwork') : t('login.error');
    // Кнопку проверки связи показываем только когда она уместна
    const diagBtn = document.getElementById('login-diag-btn');
    if(diagBtn) diagBtn.style.display = netErr ? 'block' : 'none';
    return;
  }
  // Запомнить логин, если стоит галочка
  const remember = document.getElementById('login-remember')?.checked;
  if(remember) localStorage.setItem('slon-remember-login', login);
  else localStorage.removeItem('slon-remember-login');
  currentUser = data.user;
  const res = await loadProfile();
  if(!res.ok) { if(res.reason === 'network') showProfileNetworkError(); return; }
  showApp();
}

// Подставляем сохранённый логин на странице входа
function prefillLogin() {
  const saved = localStorage.getItem('slon-remember-login');
  if(saved) {
    const emailEl = document.getElementById('login-email');
    const rememberEl = document.getElementById('login-remember');
    if(emailEl) emailEl.value = saved;
    if(rememberEl) rememberEl.checked = true;
    // фокус на поле пароля, раз логин уже введён
    const passEl = document.getElementById('login-password');
    if(passEl) passEl.focus();
  }
}

// «Выйти» — всегда полный выход к вводу пароля.
async function doLogout() {
  await fullLogout();
}

async function fullLogout() {
  // signOut идёт в сеть. Раньше его ждали без защиты, и при плохой связи выход
  // подвисал, а человек оставался в приложении. Сессию чистим в любом случае.
  try { await sb.auth.signOut(); } catch(e) { console.warn('signOut failed', e); }
  currentUser = null; currentProfile = null;
  hideSplashSafe();
  document.getElementById('boot-error').style.display = 'none';
  document.getElementById('app-page').style.display = 'none';
  document.getElementById('login-page').style.display = 'block';
  document.getElementById('login-password').value = '';
  prefillLogin();
}

// Убираем следы прежнего входа по отпечатку: фича снята, ключи в памяти
// браузера остались бы мусором на каждом телефоне.
(function cleanupOldBiometricKeys() {
  try { ['slon-bio-enabled','slon-bio-credid','slon-bio-user'].forEach(k => localStorage.removeItem(k)); }
  catch(e) {}
})();

// Возвращает { ok } или { ok:false, reason:'network'|'unknown' }.
// Оборванная связь и «такого аккаунта нет» — разные вещи: раньше они шли одной
// веткой, и моргнувший интернет выкидывал человека из системы совсем.
async function loadProfile(attempt = 1) {
  const { data, error } = await sb.from('profiles').select('*').eq('user_id', currentUser.id).maybeSingle();
  if(error) {
    // Мобильный интернет отваливается на секунды — не повод сдаваться с первого
    // раза. Три попытки с паузой, и только потом сообщение человеку.
    console.error('profile load failed', error);
    if(attempt < 3) {
      await new Promise(r => setTimeout(r, attempt * 1500));
      return loadProfile(attempt + 1);
    }
    return { ok: false, reason: 'network' };
  }
  if(data) {
    currentProfile = data;
    // Должность и цех — от них зависят права старших цеха (см. canEditScheduleDept)
    currentEmployee = null;
    if(data.employee_id) {
      // salary тянем сразу: карточка зарплаты и аттестация на главной раньше
      // ходили за той же строкой ещё двумя отдельными запросами
      const { data: emp } = await sb.from('employees').select('id,name,role,department,salary,filials,status').eq('id', data.employee_id).single();
      if(emp) currentEmployee = emp;
      // Уволенный в приложение не входит. Учётку при увольнении блокируют в Auth
      // (admin-set-user-ban) — там настоящая стена, токен просто не выдаётся.
      // Эта проверка на случай, когда учётка осталась живой: функция не
      // ответила, статус поставили из базы или руками в старой версии.
      if(emp && emp.status === 'Уволен') return await denyFiredLogin();
    }
    return { ok: true };
  }
  // Профиля нет — либо это самый первый вход в систему, либо чужой аккаунт
  const { data: adminCount, error: admErr } = await sb.from('profiles').select('id').eq('role','admin');
  if(admErr) { console.error('admin check failed', admErr); return { ok: false, reason: 'network' }; }
  if(!adminCount || adminCount.length === 0) {
    // First user ever - make them admin
    const { data: newP, error: insErr } = await sb.from('profiles').insert({ user_id: currentUser.id, name: currentUser.email, role: 'admin' }).select().single();
    if(insErr || !newP) return { ok: false, reason: 'network' };
    currentProfile = newP;
    return { ok: true };
  }
  // Unknown user - deny access
  await sb.auth.signOut();
  document.getElementById('login-error').textContent = 'Аккаунт не найден. Обратитесь к управляющему.';
  hideSplashSafe();
  document.getElementById('app-page').style.display = 'none';
  document.getElementById('login-page').style.display = 'block';
  return { ok: false, reason: 'unknown' };
}

// Уволенного разворачиваем на входе: сессию гасим, на экране входа — почему.
async function denyFiredLogin() {
  try { await sb.auth.signOut(); } catch(e) { console.warn('signOut failed', e); }
  currentUser = null; currentProfile = null; currentEmployee = null;
  const err = document.getElementById('login-error');
  if(err) err.textContent = t('login.errFired');
  hideSplashSafe();
  document.getElementById('app-page').style.display = 'none';
  document.getElementById('login-page').style.display = 'block';
  const passEl = document.getElementById('login-password');
  if(passEl) passEl.value = '';
  return { ok: false, reason: 'fired' };
}

// Заставка снимается только когда решено, что показать: приложение, вход или
// «нет связи». Функция живёт в boot.js, но зовут её и отсюда.
function hideSplashSafe() {
  const s = document.getElementById('app-splash');
  if(s) s.style.display = 'none';
}

// Профиль не загрузился из-за связи. Человек остаётся в системе: экран входа
// тут показывать нельзя — он выглядит как «вас выкинуло», а пароль ни при чём.
// Показываем отдельный экран с кнопкой «Повторить».
function showProfileNetworkError() {
  const el = document.getElementById('boot-error');
  if(!el) return;
  hideSplashSafe();
  document.getElementById('login-page').style.display = 'none';
  document.getElementById('app-page').style.display = 'none';
  el.style.display = 'flex';
}

// Повторная попытка войти в приложение с уже имеющейся сессией
async function retryBoot() {
  const btn = document.getElementById('boot-error-btn');
  if(btn) { btn.disabled = true; btn.textContent = t('boot.retrying'); }
  // Если сессию так и не удалось прочитать, начинаем со старта, а не с профиля
  const res = currentUser ? await loadProfile() : (await bootApp(), { ok: false, reason: 'restarted' });
  if(btn) { btn.disabled = false; btn.textContent = t('boot.retry'); }
  if(res.ok) {
    document.getElementById('boot-error').style.display = 'none';
    showApp();
  }
}

function showApp() {
  hideSplashSafe();
  document.getElementById('login-page').style.display = 'none';
  // Колонка: сверху переключатель филиалов, посередине прокручиваемый
  // <main>, снизу панель навигации. Раньше было 'block' — с ним колонка не
  // собиралась и панель снова начинала «летать» по экрану.
  document.getElementById('app-page').style.display = 'flex';
  // Человек начинает в своём филиале. В сохранённом выборе может лежать чужой —
  // например, остался с пилота, когда всем подставляли Чехов.
  const allowedFilials = myFilials();
  if(!allowedFilials.some(f => f.id === currentFilial)) currentFilial = allowedFilials[0].id;
  applyRolePermissions();
  renderFilialSwitcher();
  loadHome();
  checkUnreadMessages();
}

function applyRolePermissions() {
  const role = currentRole();
  // FAB-кнопки (плавающие "+") — только тем, кто реально может редактировать
  const fabAll = ['fab-hr','fab-tasks','fab-finance','fab-crm'];
  fabAll.forEach(id=>{ const el=document.getElementById(id); if(el) el.style.display='none'; });
  // Владельцу — только «+» в задачах: остальные разделы он смотрит, но не правит
  if(isBoss()) {
    const fab = document.getElementById('fab-tasks');
    if(fab) fab.style.display = 'flex';
  }
  if(canEditData()) {
    if(role === 'admin') {
      ['fab-hr','fab-tasks','fab-finance','fab-crm'].forEach(id=>{ const el=document.getElementById(id); if(el) el.style.display='flex'; });
    } else if(role === 'manager') {
      // менеджер — как управляющий, но без дашборда: HR, задачи, брони, финансы
      ['fab-hr','fab-tasks','fab-crm','fab-finance'].forEach(id=>{ const el=document.getElementById(id); if(el) el.style.display='flex'; });
    }
  }
  // Старший цеха заводит людей в свой отдел и ставит им задачи: обе кнопки «+»
  if(isDeptLead()) {
    ['fab-hr','fab-tasks'].forEach(id => {
      const el = document.getElementById(id);
      if(el) el.style.display = 'flex';
    });
  }
  // Менеджер и старший цеха заводят только рядовых сотрудников — оставляем
  // в форме добавления лишь роль «Сотрудник»
  if(role === 'manager' || isDeptLead()) {
    const addSel = document.getElementById('emp-system-role');
    if(addSel) Array.from(addSel.options).forEach(o=>{ if(o.value!=='employee') o.remove(); });
    // и только свой цех в списке отделов
    const deptSel = document.getElementById('emp-department');
    const my = myLeadDept();
    if(my && deptSel) {
      Array.from(deptSel.options).forEach(o=>{ if(o.value !== my) o.remove(); });
      deptSel.value = my;
    }
  }
  // Кнопка админ-панели в нижней навигации — теперь и у менеджера
  const navAdmin = document.getElementById('nav-admin');
  if(navAdmin) navAdmin.style.display = canOpenAdminPanel() ? 'flex' : 'none';

  if(role === 'employee') {
    const statsGrid = document.getElementById('home-stats-grid');
    if(statsGrid) statsGrid.style.display='none';
  }
  // Пометка "режим наблюдателя" для владельца
  document.body.classList.toggle('boss-readonly', isBoss());
}

// Экраны в гостевой зоне — пока только владельцу. Функция обкатывается на
// живом зале: пока не понятно, приживётся ли она, показывать её всей команде
// рано. Снять ограничение — убрать проверку и переписать политики в базе.
const SCREENS_PREVIEW_USERS = ['8d0f1022-502a-4d46-95bf-743d564ba505'];
function canSeeScreens() {
  return !!currentUser && SCREENS_PREVIEW_USERS.indexOf(currentUser.id) >= 0;
}

// Владелец приложения — Самойлов (роль admin, полные права). Роль boss в базе —
// это НЕ владелец, а наблюдатель только для просмотра; с 16.12.2026 она
// подписана «Директор» (у неё Цой, директор заведения). Всё «только
// владельцу» завязано на этот id, а не на роль.
const OWNER_USER_ID = '8d0f1022-502a-4d46-95bf-743d564ba505';
function isOwner(userId) { return (userId || currentUser?.id) === OWNER_USER_ID; }
// Подпись роли: владельцу — «Владелец», остальным — по роли
function roleLabelFor(role, userId) {
  if(isOwner(userId)) return t('role.owner');
  return { admin: t('role.admin'), manager: t('role.manager'), employee: t('role.employee'), boss: t('role.boss') }[role] || '';
}

// Чек-листы и фото к ним временно закрыты (23.12.2026, решение владельца):
// всем, кроме него, вместо экрана — «идут работы». Вернуть: здесь false И
// включить в базе задания checklist-remind и checklist-overdue
// (см. миграцию 2026-12-23_checklists_pause.sql), иначе сроки не проверяются.
const CHECKLISTS_PAUSED = true;
function checklistsPaused() { return CHECKLISTS_PAUSED && !isOwner(); }

// Фотоотчёт по зонам с проверкой ИИ (js/zones.js) — пока только владельцу:
// 15.12.2026 он попросил сначала проверить сам. Открыть всем — убрать
// проверку здесь; права менеджеров в базе уже есть.
const ZONES_PREVIEW_USERS = [OWNER_USER_ID];
function canSeeZones() {
  return !!currentUser && ZONES_PREVIEW_USERS.indexOf(currentUser.id) >= 0;
}

function openMoreMenu() {
  // Группы разделов. show определяет, кому пункт виден.
  const groups = [
    { title:t('more.group.personal'), items:[
      {id:'profile', label:'📄 '+t('more.profile'), show:true},
      {id:'mynotes', label:'📝 '+t('more.mynotes'), show: canEditData() || isBoss()},
      {id:'help', label:'💡 '+t('more.help'), show:true},
    ]},
    { title:t('more.group.work'), items:[
      {id:'knowledge', label:'📚 '+t('more.knowledge'), show:true},
      {id:'stoplist', label:'🚦 '+t('more.stoplist'), show:true},
      {id:'supply', label:'🧴 '+t('more.supply'), show:true},
      {id:'dishware', label:'🍽️ '+t('more.dishware'), show:true},
      {id:'cleaning', label:'🧹 '+t('more.cleaning'), show:true},
      {id:'calendar', label:'📅 '+t('more.calendar'), show:true},
    ]},
    { title:t('more.group.team'), items:[
      {id:'hr', label:'👥 '+t('more.hr'), show:true},
      {id:'bonus', label:'📊 '+t('more.bonus'), show: isOwner()}, // 18.12.2026: пока только владельцу — правила дорабатываются
      {id:'teamchat', label:'💬 '+t('more.teamchat'), show:true},
      {id:'feed', label:'📢 '+t('more.feed'), show:true},
      {id:'reviews', label:'⭐ '+t('more.reviews'), show:true},
    ]},
    { title:t('more.group.manage'), items:[
      {id:'finance', label:'💰 '+t('more.finance'), show: canSeeFinance()},
      {id:'dashboard', label:'📈 '+t('more.dashboard'), show: canSeeAdminPanel() || (typeof hookahCanSeeStats === 'function' && hookahCanSeeStats())},
      {id:'directory', label:'📇 '+t('more.directory'), show: canEditData() || isBoss()},
      {id:'admin', label:'⚙️ '+t('more.admin'), show: canOpenAdminPanel()},
      {id:'screens', label:'📺 Экраны', show: canSeeScreens()},
    ]},
  ];
  const menu = document.getElementById('more-menu-items');
  menu.innerHTML = groups.map(g=>{
    const visible = g.items.filter(i=>i.show);
    if(visible.length===0) return '';
    return `<div class="more-menu-group-title">${g.title}</div>` +
      visible.map(i=>{
        const sp = i.label.indexOf(' ');
        const icon = i.label.slice(0, sp);
        const text = i.label.slice(sp+1);
        const showDot = (i.id==='teamchat' && typeof hasUnreadChat!=='undefined' && hasUnreadChat);
        const dot = (i.id==='teamchat')
          ? `<span id="teamchat-menu-dot" style="display:${showDot?'inline-block':'none'};width:8px;height:8px;margin-left:8px;background:#A13C3C;border-radius:50%;vertical-align:middle"></span>` : '';
        return `<button class="more-menu-item" onclick="showScreen('${i.id}', null)"><span class="more-menu-icon">${icon}</span><span>${text}</span>${dot}</button>`;
      }).join('');
  }).join('');
  openModal('modal-more-menu');
}

function showScreen(name, btn) {
  if(name==='bonus' && !isOwner()) name = 'home';
  document.querySelectorAll('.screen').forEach(s=>s.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach(b=>b.classList.remove('active'));
  const scr = document.getElementById('screen-'+name);
  if(scr) scr.classList.add('active');
  if(btn) btn.classList.add('active');
  closeModal('modal-more-menu');
  if(name==='home') loadHome();
  if(name==='hr') loadHR();
  if(name==='tasks') { loadTasks(); startTasksPolling(); }
  else { if(typeof stopTasksPolling === 'function') stopTasksPolling(); }
  if(name==='admin') loadAdmin();
  if(name==='checklist') { initChecklistScreen(); }
  if(name==='schedule') loadSchedule();
  if(name==='finance') loadFinance();
  if(name==='teamchat') initTeamChat();
  if(name==='profile') loadProfile2();
  if(name==='knowledge') loadKnowledgeBase();
  if(name==='supply') loadSupply();
  if(name==='dishware') loadDishware();
  if(name==='cleaning') loadCleaning();
  if(name==='stoplist') loadStopList();
  if(name==='bonus') loadBonus();
  if(name==='directory') loadDirectory();
  if(name==='reviews') loadReviews();
  if(name==='feed') loadFeed();
  if(name==='calendar') loadCalendar();
  if(name==='dashboard') loadDashboard();
  if(name==='mynotes') loadMyNotes();
  if(name==='help') loadHelp();
  if(name==='screens') loadScreens();
}

// LOG ACTIVITY
async function logActivity(action, details) {
  try {
    await sb.from('activity_log').insert({
      user_id: currentUser?.id,
      user_name: currentProfile?.name || currentUser?.email,
      action, details
    });
  } catch(e) {}
}

