async function loadHome() {
  const d = new Date();
  document.getElementById('home-date').textContent = fmtLocale(d, {weekday:'long', day:'numeric', month:'long'});
  document.getElementById('finance-period').textContent = fmtLocale(d, {month:'long', year:'numeric'});
  const role = currentProfile?.role;
  const name = currentProfile?.name || currentUser?.email;
  document.getElementById('home-welcome-text').textContent = t('home.welcome', {name});
  const roleLabels = { admin: t('role.admin'), manager: t('role.manager'), employee: t('role.employee'), boss: t('role.boss') };
  document.getElementById('home-role-text').textContent = roleLabelFor(role);
  if(typeof flushPendingCheckinVideo === 'function') flushPendingCheckinVideo();
  loadHomeAnnouncements();
  if(typeof renderNewYear === 'function') renderNewYear();
  if(typeof renderInstallCard === 'function') renderInstallCard();
  if(typeof renderStopListCard === 'function') renderStopListCard();
  if(typeof renderHookahCard === 'function') renderHookahCard();
  if(typeof renderFiveMinCard === 'function') renderFiveMinCard();
  if(typeof renderKassaCard === 'function') renderKassaCard();
  try {
    const todayStr = today();
    const shiftDay = businessToday(); // смена 12:00–03:00 = один кассовый день (ночью = вчера)
    const empId = currentProfile?.employee_id;

    // Все запросы главного экрана уходят разом. Раньше они шли цепочкой —
    // задачи, потом смена, потом отметка, потом зарплата — и на мобильном
    // интернете каждый добавлял свои полсекунды к появлению экрана.
    let tasksQuery = sb.from('tasks').select('*').eq('due_date', todayStr);
    if(role === 'employee') tasksQuery = tasksQuery.eq('assigned_to_id', currentUser.id);
    else tasksQuery = tasksQuery.eq('filial', currentFilial);

    const [tasksRes, shiftsRes, attRes, booksRes, finsRes] = await Promise.all([
      tasksQuery,
      empId ? sb.from('schedules').select('*').eq('date', shiftDay).eq('employee_id', empId) : Promise.resolve({}),
      empId ? sb.from('attendance').select('*').eq('employee_id', empId).eq('date', shiftDay) : Promise.resolve({}),
      role !== 'employee' ? sb.from('bookings').select('id').eq('date', todayStr).eq('filial', currentFilial) : Promise.resolve({}),
      (role !== 'employee' && canSeeFinance()) ? sb.from('finances').select('amount').eq('date', shiftDay).eq('type','income').eq('filial', currentFilial) : Promise.resolve({}),
    ]);

    const tasks = tasksRes.data;
    const done = (tasks||[]).filter(t=>t.status==='done').length;
    const total = (tasks||[]).length;
    const pct = total ? Math.round(done/total*100) : 0;
    document.getElementById('home-progress-bar').style.width = pct+'%';
    document.getElementById('home-tasks-text').textContent = total ? t('home.tasksDone',{done,total}) : t('home.noTasksToday');
    const myEl = document.getElementById('home-my-tasks');
    if(!tasks||tasks.length===0) { myEl.innerHTML=`<div class="empty"><div class="empty-icon">✅</div><div class="empty-text">${t('home.noTasksToday')}</div></div>`; }
    else {
      // Рисуем задачи сразу, а точки непрочитанных комментариев дорисовываем,
      // когда придёт ответ — раньше список ждал этот запрос впустую
      myEl.innerHTML = tasks.map(t=>taskHTML(t)).join('');
      if(typeof computeTaskUnread === 'function') {
        computeTaskUnread(tasks.map(t=>t.id))
          .then(() => { myEl.innerHTML = tasks.map(t=>taskHTML(t)).join(''); })
          .catch(()=>{});
      }
    }

    // Смена и отметка прихода — одной карточкой в самом верху экрана
    if(empId) {
      const myShifts = shiftsRes.data;
      // Строк на день может быть две — смена в одном филиале и выходной в другом
      const myShift = pickDayShift(myShifts);
      const attRecord = (attRes.data && attRes.data[0]) || null;
      renderShiftAndAttendance(myShift, attRecord);
      // Позиция в зале — сразу под сменой: официант открывает приложение в
      // начале смены как раз чтобы узнать свои столы. Свой запрос, экран не держим.
      loadPositionCard(myShift);

      // Моя зарплата за сегодня
      loadSalaryCard(attRecord);
      // Аттестация по меню (официантам, по субботам) — свои запросы, не держим экран
      loadQuizCard();
    }

    // Заявки на замену и об опоздании. Снаружи блока «если есть employee_id»:
    // у управляющего аккаунт бывает не привязан к сотруднику, а решать по
    // заявкам ему всё равно нужно. Свой запрос, экран не держим.
    if(typeof loadRequestsCard === 'function') loadRequestsCard();

    // Telegram link card
    const tgCard = document.getElementById('telegram-link-card');
    if(tgCard) {
      if(!currentProfile?.telegram_id) {
        // Привязка в одно нажатие. Прежняя инструкция из четырёх шагов (чужой
        // @userinfobot, переписать числовой ID руками) не работала: на Истикболе
        // шесть человек из смены так её и не прошли, и бот для них молчал.
        // Теперь кнопка сама открывает бота с разовым кодом.
        // Ручной ввод ID оставлен свёрнутым — на случай, если ссылка не откроется.
        tgCard.innerHTML = `<div class="card" style="background:#E8F4FD;border:1px solid #b3d9f2;margin-bottom:12px">
          <div style="font-size:13px;font-weight:600;color:#1A6FA8">${t('home.tg.title')}</div>
          <div style="font-size:12px;color:#666;margin:6px 0 10px">${t('home.tg.desc')}</div>
          <div id="tg-link-body">
            <button onclick="linkTelegram()" style="width:100%;background:var(--gold-dark);color:#fff;border:none;border-radius:10px;padding:12px;font-size:14px;font-weight:600;cursor:pointer">${t('home.tg.connect')}</button>
          </div>
          <div style="text-align:center;margin-top:8px">
            <span onclick="toggleTelegramCard()" style="font-size:11px;color:#1A6FA8;cursor:pointer;text-decoration:underline">${t('home.tg.manual')}</span>
          </div>
          <div id="tg-card-body" style="display:none;margin-top:10px">
            <div style="display:flex;gap:8px">
              <input class="form-input" id="tg-id-input" placeholder="Например: 123456789" style="flex:1;padding:10px">
              <button onclick="saveTelegramId()" style="background:var(--gold-dark);color:#fff;border:none;border-radius:10px;padding:0 16px;font-size:13px;font-weight:600;cursor:pointer">${t('home.tg.save')}</button>
            </div>
          </div>
        </div>`;
      } else {
        tgCard.innerHTML = '';
      }
    }

    if(role !== 'employee') {
      document.getElementById('home-bookings').textContent = (booksRes.data||[]).length;
      const revEl = document.getElementById('home-revenue');
      const revCard = revEl ? revEl.closest('.card') : null;
      if(canSeeFinance()) {
        revEl.textContent = formatNum((finsRes.data||[]).reduce((s,f)=>s+Number(f.amount),0));
        if(revCard) revCard.style.display = '';
      } else {
        // менеджер не видит финансы — прячем карточку выручки
        if(revCard) revCard.style.display = 'none';
      }
    }
  } catch(e) { console.error(e); }
}

function toggleTelegramCard() {
  const b = document.getElementById('tg-card-body');
  if(b) b.style.display = b.style.display === 'none' ? 'block' : 'none';
}

// ATTENDANCE
function getCurrentTimeStr() {
  const d = new Date();
  return d.getHours().toString().padStart(2,'0') + ':' + d.getMinutes().toString().padStart(2,'0');
}

// Смена и отметка прихода рисуются вместе: раньше это были две отдельные
// карточки подряд — тёмная с часами смены и белая с кнопкой. Вместе они
// занимали пол-экрана, из-за чего кнопку сдвигало вниз. Теперь один блок:
// часы смены и кнопка под ними, всё видно без прокрутки.
// Запись о приходе приезжает вместе с остальными данными главного экрана
// (loadHome), поэтому карточка только рисует — своего запроса у неё нет.
// Напоминание кальянным мастерам после отметки прихода (16.12.2026, просьба
// владельца): карточка под отметкой на главной, пока идёт смена. Видна только
// цеху «Кальянные мастера» и только до даты until. Миксы прислал владелец:
// состав в процентах и вкус одной строкой.
const HOOKAH_CHECKIN_REMINDER = {
  dept: 'Кальянные мастера',
  until: '2027-01-07',
  title: '🎄 Не забывай про новогодние миксы!',
  text: 'Предлагай гостям праздничные вкусы — это настроение и твои чаевые.',
  mixes: [
    { icon: '🍊', taste: 'Праздничный цитрусовый десерт с пряностью', parts: [['Мандарин', 40], ['Апельсин', 25], ['Ваниль', 20], ['Корица', 15]] },
    { icon: '❄️', taste: 'Кисло-сладкий, морозный, ягодный', parts: [['Клюква', 35], ['Малина', 25], ['Гранат', 25], ['Лёгкая мята', 15]] },
    { icon: '🧇', taste: 'Рождественская выпечка', parts: [['Вафли', 35], ['Ваниль', 25], ['Карамель', 25], ['Корица', 15]] },
    { icon: '🌲', taste: 'Свежий зимний лес', parts: [['Зелёное яблоко', 35], ['Лесные ягоды', 30], ['Мята', 20], ['Лимон', 15]] },
    { icon: '🍒', taste: 'Насыщенный праздничный десерт', parts: [['Вишня', 35], ['Шоколад', 25], ['Гранат', 25], ['Ваниль', 15]] },
    // Ниже — добавлены по просьбе «накидай ещё», составлены не владельцем
    { icon: '☕', taste: 'Горячий шоколад у камина', parts: [['Шоколад', 40], ['Сливки', 25], ['Ваниль', 20], ['Корица', 15]] },
    { icon: '🥧', taste: 'Тёплый яблочный штрудель', parts: [['Яблоко', 40], ['Печенье', 20], ['Корица', 20], ['Ваниль', 20]] },
    { icon: '🍷', taste: 'Безалкогольный глинтвейн: ягоды, цитрус, пряности', parts: [['Красный виноград', 35], ['Апельсин', 25], ['Вишня', 20], ['Корица', 20]] },
    { icon: '🍐', taste: 'Медовая груша с имбирём — тёплый и пряный', parts: [['Груша', 40], ['Мёд', 20], ['Имбирь', 20], ['Лимон', 20]] },
    { icon: '🥥', taste: 'Снежный кокос — сливочный и прохладный', parts: [['Кокос', 35], ['Белый шоколад', 25], ['Ваниль', 25], ['Мята', 15]] },
  ],
};
function hookahReminderHTML(record) {
  const r = HOOKAH_CHECKIN_REMINDER;
  if(!record || currentEmployee?.department !== r.dept || ymdLocal(new Date()) > r.until) return '';
  const mixes = r.mixes.map(m => `
    <div style="background:rgba(255,255,255,0.1);border-radius:10px;padding:10px 12px;margin-top:8px">
      <div style="font-size:14px;font-weight:700">${m.icon} ${escapeHtml(m.taste)}</div>
      <div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:7px">${m.parts.map(([name, pct]) =>
        `<span style="background:rgba(255,255,255,0.16);border-radius:999px;padding:3px 9px;font-size:12px;white-space:nowrap">${escapeHtml(name)} <b>${pct}%</b></span>`).join('')}</div>
    </div>`).join('');
  return `<div class="card" style="background:linear-gradient(135deg,#7a1020,#b8232f);border:none;color:#fff;margin-bottom:12px">
    <div style="font-size:16px;font-weight:700">${escapeHtml(r.title)}</div>
    <div style="font-size:13px;opacity:0.9;margin-top:4px;line-height:1.4">${escapeHtml(r.text)}</div>${mixes}
  </div>`;
}

function renderShiftAndAttendance(myShift, record) {
  const shiftEl = document.getElementById('home-shift-card');
  const attEl = document.getElementById('home-attendance-card');
  if(shiftEl) shiftEl.innerHTML = '';
  if(attEl) attEl.innerHTML = '';

  if(!myShift) return;                       // смены сегодня нет — и отмечаться нечего
  if(myShift.is_day_off) {
    if(shiftEl) shiftEl.innerHTML = `<div class="card" style="background:linear-gradient(135deg,#EAF3DE,#d4edda);border:none;margin-bottom:12px"><div style="text-align:center;padding:8px"><div style="font-size:28px">🌴</div><div style="font-size:15px;font-weight:600;color:#3B6D11;margin-top:4px">${t('home.dayOff')}</div></div></div>`;
    return;
  }
  if(!attEl) return;

  try {
    const head = `<div style="font-size:11px;opacity:0.7;margin-bottom:4px">${t('home.shiftToday')} · ${getFilialName(myShift.filial||'istikbol')}</div>
      <div style="font-size:24px;font-weight:700">🕐 ${myShift.shift_start||''} — ${myShift.shift_end||''}</div>
      ${myShift.note?`<div style="font-size:12px;opacity:0.7;margin-top:4px">${escapeHtml(myShift.note)}</div>`:''}`;

    let body;
    if(!record) {
      // Главное действие начала смены — кнопка золотая и во всю ширину карточки
      body = `<button onclick="startCheckIn()" style="width:100%;margin-top:14px;background:var(--gold);color:#1a1a1a;border:none;border-radius:10px;padding:13px;font-size:15px;font-weight:700;cursor:pointer">${t('att.recordBtn')}</button>
        <div style="font-size:11px;opacity:0.65;margin-top:8px;line-height:1.4">${t('att.startsAt',{time:myShift.shift_start})}</div>`;
    } else {
      // Отметки ухода нет: смену закрывает график, а не кнопка в телефоне.
      const lateBadge = record.is_late ? `<span class="badge badge-red" style="margin-left:6px">${t('att.late')}</span>` : `<span class="badge badge-green" style="margin-left:6px">${t('att.onTime')}</span>`;
      // Видео могло не долететь (камера не открылась, связь оборвалась,
      // приложение выгрузили) — приход при этом засчитан, и человек досылает
      // видео одной кнопкой, хоть через час.
      // Пока идёт сама отметка, карточка уже нарисована, а видео ещё только
      // снимается — и человек видел красное «видео не отправлено» с кнопкой
      // «дослать». Многие жали её и снимались второй раз: в хранилище копились
      // дубли, которые база к отметке уже не пускает (видео можно только
      // дослать, перезаписать нельзя). Пока съёмка идёт — спокойный статус.
      const needVideo = (record.checkin_video || record.manual_by) ? '' : checkinVideoPending ? `
        <div style="font-size:12px;opacity:0.8;margin-top:8px;line-height:1.4">${t('att.videoInProgress')}</div>` : `
        <button onclick="startResendVideo(${record.id})" style="width:100%;margin-top:10px;background:rgba(255,255,255,0.14);color:#fff;border:none;border-radius:10px;padding:11px;font-size:14px;font-weight:600;cursor:pointer">${t('att.resendVideoBtn')}</button>
        <div style="font-size:12px;color:#ff9b9b;margin-top:6px;line-height:1.4">${t('att.noVideoYet')}</div>`;
      body = `<div style="font-size:14px;margin-top:12px;padding-top:12px;border-top:1px solid rgba(255,255,255,0.12)">✅ ${t('att.arrivedAt')} <b>${record.check_in_time}</b>${lateBadge}</div>
        ${needVideo}`;
    }

    attEl.innerHTML = `<div class="card" style="background:linear-gradient(135deg,#1a1a2e,#2d2b6b);border:none;color:#fff;margin-bottom:12px">
      ${head}
      ${body}
      <div id="checkin-status" style="font-size:12px;opacity:0.75;margin-top:8px;text-align:center;line-height:1.4"></div>
    </div>${hookahReminderHTML(record)}`;
  } catch(e) { console.error(e); attEl.innerHTML = `<div class="card" style="margin-bottom:12px"><div class="card-title">${t('att.title')}</div><div style="font-size:12px;color:#A32D2D">${t('att.loadErr')}</div></div>`; }
}

// Позиция официанта в зале: какие столы он сегодня обслуживает.
// Раздачу считает база (waiter_positions_assign) — здесь только показываем.
// Карточка рисуется всем, у кого позиция на сегодня есть; у остальных цехов её
// не будет просто потому, что раздача касается только официантов.
async function loadPositionCard(myShift) {
  const el = document.getElementById('home-position-card');
  if(!el) return;
  el.innerHTML = '';
  try {
    if(!currentProfile?.employee_id) return;
    if(myShift && myShift.is_day_off) return;          // в выходной столов нет
    const day = businessToday();
    const { data: rows } = await sb.from('waiter_position_assignments')
      .select('position_ids,employee_name,split_from').eq('date', day).eq('employee_id', currentProfile.employee_id);
    const mine = rows && rows[0];
    if(!mine || !mine.position_ids || !mine.position_ids.length) return;

    const { data: positions } = await sb.from('waiter_positions')
      .select('id,name,tables_list,sort').in('id', mine.position_ids).order('sort');
    if(!positions || !positions.length) return;

    // Кто на остальных позициях — официанту это нужно не меньше своей: понятно,
    // к кому идти с чужим столом и кого подменять.
    const { data: others } = await sb.from('waiter_position_assignments')
      .select('employee_name,position_ids').eq('date', day).eq('filial', currentFilial)
      .neq('employee_id', currentProfile.employee_id);

    const otherNames = [];
    for(const o of (others||[])) {
      const { data: op } = await sb.from('waiter_positions').select('name').in('id', o.position_ids||[]);
      otherNames.push(`${(op||[]).map(p=>escapeHtml(p.name)).join(' + ')} — ${escapeHtml(shortName(o.employee_name))}`);
    }

    // Пока вышли не все, зал общий: официант с 11:00 до прихода второго и
    // третьего обслуживает всё. Час деления — начало последней смены дня, он
    // посчитан при раздаче. Если человек сам выходит последним, оговорка ему не
    // нужна — он и есть тот, с кого зал делится.
    const splitFrom = (mine.split_from || '').slice(0,5);
    const myStart = (myShift?.shift_start || '').slice(0,5);
    const sharedNote = (splitFrom && myStart && splitFrom > myStart)
      ? `<div style="font-size:13px;margin-top:8px;padding:8px 10px;background:rgba(255,255,255,0.12);border-radius:8px;line-height:1.45">${t('pos.sharedUntil',{time:splitFrom})}</div>` : '';

    el.innerHTML = `<div class="card" style="background:linear-gradient(135deg,#16352b,#1f5e43);border:none;color:#fff;margin-bottom:12px">
      <div style="font-size:11px;opacity:0.75;margin-bottom:4px;text-transform:uppercase">${t('pos.myToday')}</div>
      <div style="font-size:22px;font-weight:700">${positions.map(p=>escapeHtml(p.name)).join(' + ')}</div>
      <div style="font-size:15px;margin-top:6px;line-height:1.5">${t('pos.tables')}: <b>${positions.map(p=>escapeHtml(p.tables_list)).join(' · ')}</b></div>
      ${sharedNote}
      ${otherNames.length?`<div style="font-size:12px;opacity:0.8;margin-top:10px;padding-top:10px;border-top:1px solid rgba(255,255,255,0.15);line-height:1.6">${otherNames.join('<br>')}</div>`:''}
    </div>`;
  } catch(e) { console.error('position card', e); }
}

// «Соснин Владислав Николаевич» → «Соснин Владислав»: в карточку помещается
// список из трёх человек, а отчество в зале никто не использует.
function shortName(full) {
  const parts = String(full||'').trim().split(/\s+/);
  return parts.slice(0, 2).join(' ');
}

// Карточка "Моя зарплата" на главном экране — за СЕГОДНЯ (за период — в личном кабинете)
// Ставка берётся из currentEmployee, отметка прихода — из уже загруженной записи:
// раньше карточка делала два своих запроса поверх тех же данных.
function loadSalaryCard(record) {
  const el = document.getElementById('home-salary-card');
  if(!el) return;
  el.innerHTML = '';
  try {
    if(!currentProfile?.employee_id) return;
    const rate = Number(currentEmployee?.salary) || 0;
    if(!rate) return;

    const worked = record?.check_in_time ? 1 : 0;
    const penalty = Number(record?.penalty) || 0;
    const earned = worked * rate;
    const total = earned - penalty;

    el.innerHTML = `<div class="card" style="margin-bottom:12px;background:linear-gradient(135deg,#2d2416,#4a3a1f);border:none;color:#f0e9db">
      <div style="font-size:11px;opacity:0.7;margin-bottom:8px;text-transform:uppercase">${t('salary.todayTitle')}</div>
      <div style="font-size:28px;font-weight:700;margin-bottom:10px">${formatNum(total)} <span style="font-size:14px;opacity:0.7">${t('common.sum')}</span></div>
      <div style="display:flex;gap:16px;font-size:12px;opacity:0.85;flex-wrap:wrap">
        <div>${t('salary.rate')}: <b>${formatNum(rate)}</b></div>
        ${!worked?`<div>${t('salary.notMarked')}</div>`:''}
        ${penalty>0?`<div style="color:#ff9b9b">${t('salary.penalty')}: <b>−${formatNum(penalty)}</b></div>`:''}
      </div>
    </div>`;
  } catch(e) { console.error('salary card', e); }
}
// Опоздание и штраф больше не считаются на клиенте — это делает триггер
// attendance_guard() в базе (миграция 2026-08-03_attendance_server_time.sql).
// Лестница штрафов живёт только там, иначе телефон снова станет источником правды.

// ===== Запись видео прихода внутри приложения =====
// Раньше открывалась системная камера: видео оставалось в галерее телефона, а
// само приложение уходило в фон — и Android спокойно выгружал его из памяти
// вместе с недогруженной отметкой. Теперь снимаем прямо в приложении: ролик
// живёт только в памяти страницы, в галерею не попадает, приложение не
// сворачивается, а размер файла мы задаём сами — секунды вместо минут загрузки.
const CHECKIN_SECONDS = 4;       // столько пишем: этого хватает подтвердить, что человек на месте
// Ролик держим лёгким намеренно: отметка идёт с улицы, по мобильной связи, и
// каждые лишние полмегабайта — это лишние секунды, за которые человек успеет
// уйти с экрана. 400 кбит/с на кадре 640x480 хватает, чтобы узнать человека,
// а весит ролик около 0,2 МБ против прежних 0,5.
const CHECKIN_BITRATE = 400000;
// Выше этого ролик пережимаем. Съёмка внутри приложения даёт ~0,2 МБ, так что
// порог задевает только видео из системной камеры.
const CHECKIN_MAX_MB = 1.5;
let checkinStream = null;
let checkinRecorder = null;
let checkinTimer = null;
// Почему не удалось снять внутри приложения: 'NotAllowedError' — человек (или
// Android) запретил камеру, 'unsupported' — старая сборка APK без разрешения
// CAMERA в манифесте (такие собирались до 07.08.2026). Нужно, чтобы сказать
// человеку и старшим не «что-то пошло не так», а что именно чинить: три
// телефона снимали системной камерой неделями, и никто не знал причины.
let checkinCameraError = null;

// Умеет ли телефон снимать внутри страницы. Старый Android-webview в APK до
// пересборки — не умеет, для него остаётся системная камера.
function canRecordInApp() {
  return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
}

// Человеку — что делать прямо сейчас, а не «камера не открылась»
function checkinCameraHint() {
  if(checkinCameraError === 'NotAllowedError') return t('att.camDenied');
  if(checkinCameraError === 'unsupported')     return t('att.camOld');
  return t('att.cameraBlocked');
}

// Кодек просим ЯВНО, а не просто «video/mp4».
//
// Почему: на Redmi с Android 15 браузер по запросу «video/mp4» без кодека
// отдавал VP9 внутри mp4 (ролики Азалии с 06.09 — единственные такие из
// двадцати девяти человек: у всех остальных H.264). На её собственном телефоне
// такое видео открывается, а на айфоне — нет: iOS не умеет VP9 в mp4 вовсе.
// Со стороны это выглядело как «сняла видео, а приложение не засчитало»: в
// отметке ссылка есть, руководитель жмёт 🎥 и видит чёрный квадрат.
//
// H.264 baseline играет везде — и в приложении, и на айфоне, и в телеграме,
// поэтому он первый в списке, а безымянные варианты остаются запасными.
function pickRecorderMime() {
  const types = [
    'video/mp4;codecs=avc1.42E01E',   // H.264 baseline — играет везде
    'video/mp4;codecs=avc1',
    'video/mp4',
    'video/webm;codecs=h264',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  for(const ty of types) { if(MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(ty)) return ty; }
  return '';
}

// onReady(file) — куда девать снятый ролик: к какой записи о приходе его дописать
let checkinOnReady = null;
let checkinBusy = false;          // защита от второго нажатия, пока идёт отметка
// Идёт съёмка или отправка видео. Живёт дольше checkinBusy: тот снимается,
// как только запись пошла, а видео в этот момент ещё пишется и грузится.
// Пока флаг поднят, карточка не пугает красным «видео не отправлено» —
// именно оно заставляло людей сниматься второй раз.
let checkinVideoPending = false;

// ПОРЯДОК: сначала видео, потом приход в базу (с 16.12.2026).
//
// С 12.08 до 16.12 было наоборот — приход записывался до камеры. Тогда это
// спасало телефоны со сборками APK до 07.08 (без разрешения CAMERA: съёмка
// уходила в системную камеру, Android выгружал приложение, отметки не было
// вовсе). Но этим стали пользоваться: нажал «Отмету», приход засчитан, а
// запись отменил или закрыл приложение — и никому ничего не пришло. За месяц
// до 16.12 у трёх человек без видео была половина и больше отметок, при том
// что на таких же телефонах у остальных видео уходит.
// Старых сборок в логах к 16.12 нет (все APK — SlonApp/1.2.4).
//
// Теперь отметка появляется, только когда ролик уже снят (непустой файл).
// Отмена, закрытие приложения, пустая запись — отметки нет, нужно снять заново.
// Отправка самого файла по-прежнему идёт после записи прихода, с повторами и
// досылкой из IndexedDB: слабая связь не должна стоить человеку опоздания.
async function startCheckIn() {
  if(checkinBusy) return;
  checkinBusy = true;
  try {
    // Гео — ПЕРВЫМ шагом, до камеры: далеко от заведения — снимать незачем.
    // Если у филиала точка не задана, проверки нет.
    setCheckInStatus(t('att.checkGeo'));
    const { data: myShifts } = await sb.from('schedules').select('*').eq('date', businessToday()).eq('employee_id', currentProfile.employee_id);
    const geo = await verifyCheckinLocation(pickDayShift(myShifts)?.filial || currentFilial);
    if(!geo.ok) { setCheckInStatus(geo.message, 'bad'); showToast(geo.message); return; }
    setCheckInStatus(geo.soft || '', geo.soft ? 'bad' : '');
    checkinOnReady = finishCheckInWithVideo;
    const how = await recordCheckinVideo();
    if(how === 'recording') return;          // дальше — onstop → finishCheckInWithVideo
    // Камера в приложении не открылась. Если открылась системная ('fallback'),
    // отметка запишется, когда человек снимет ролик там. Подсказку, что чинить,
    // показываем в любом случае, старшим — сообщаем: без видео человек теперь
    // отметиться не сможет, и узнать об этом надо до опоздания, а не после.
    const hint = checkinCameraHint();
    setCheckInStatus(hint === t('att.cameraBlocked') ? hint : hint + ' ' + t('att.noMarkWithoutVideo'), 'bad');
    if(how === 'none') checkinOnReady = null;
    notifyCheckinCameraFail();
  } finally { checkinBusy = false; }
}

// Ролик снят — теперь записываем приход и сразу прикладываем к нему видео
async function finishCheckInWithVideo(file) {
  if(checkinBusy) return;
  checkinBusy = true;
  checkinVideoPending = true;               // карточка не пугает «видео не отправлено»
  try {
    if(!(await faceCheckPassed(file))) { checkinVideoPending = false; return; }
    const ctx = await checkIn();
    if(!ctx) { checkinVideoPending = false; return; }
    await sendResendVideo(ctx.rec.id, file);
  } finally { checkinBusy = false; checkinVideoPending = false; }
}

// Ролик прошёл проверку лица? Нет — говорим «сними нормально», пишем в журнал.
// Общая для новой отметки и для «Дослать видео»: 16.12 через досылку к утренней
// отметке без видео прошёл ролик с закрытой рукой камерой — там проверки не было.
async function faceCheckPassed(file, recordId) {
  const frames = checkinFrames.length ? checkinFrames : await framesFromVideoFile(file);
  checkinFrames = [];
  const verdict = await checkCheckinFace(frames);
  if(verdict.ok) return true;
  const msg = recordId ? t('att.retakeVideoResend') : t('att.retakeVideo');
  setCheckInStatus(msg, 'bad'); showToast(msg);
  logCheckinFailure({ recordId, stage: 'face', reason: verdict.reason, bytes: file?.size });
  return false;
}

// ===== Проверка «в кадре лицо» (16.12.2026) =====
// Снимали пол или закрывали камеру пальцем — такой ролик не засчитываем.
// Два шага: сперва сам телефон отсекает чёрный и однотонный кадр (палец на
// камере) — это мгновенно и без сети; потом ИИ (edge-функция check-face)
// смотрит, есть ли лицо. Если ИИ недоступен или думает дольше 12 с — отметку
// пропускаем: из-за нашей поломки человек без прихода остаться не должен.
let checkinFrames = [];
const FACE_CHECK_WAIT = 12000;

// Кадр с видео → JPEG base64 шириной 320 px
function grabVideoFrame(video) {
  try {
    if(!video || !video.videoWidth) return null;
    const w = 320, h = Math.round(320 * video.videoHeight / video.videoWidth) || 240;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(video, 0, 0, w, h);
    return c.toDataURL('image/jpeg', 0.7);
  } catch(e) { return null; }
}

// Ролик из системной камеры: кадры достаём из файла. Не вышло — пустой список.
function framesFromVideoFile(file) {
  return new Promise(resolve => {
    let url, done = false;
    const finish = (frames) => { if(done) return; done = true; try { URL.revokeObjectURL(url); } catch(e) {} resolve(frames); };
    try {
      url = URL.createObjectURL(file);
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
      const frames = [];
      const marks = [];
      v.onloadedmetadata = () => {
        const d = isFinite(v.duration) && v.duration > 0 ? v.duration : 4;
        marks.push(Math.min(1, d / 3), d / 2, Math.max(0, d - 0.5));
        v.currentTime = marks.shift();
      };
      v.onseeked = () => {
        const f = grabVideoFrame(v); if(f) frames.push(f);
        if(marks.length && frames.length < 3) v.currentTime = marks.shift(); else finish(frames);
      };
      v.onerror = () => finish([]);
      setTimeout(() => finish(frames), 6000);
    } catch(e) { finish([]); }
  });
}

// Тёмный или однотонный кадр (палец на камере, камера в стол). Считаем по
// уменьшенной копии 32×24: средняя яркость и разброс.
function frameLooksBlocked(dataUrl) {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement('canvas'); c.width = 32; c.height = 24;
        const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0, 32, 24);
        const px = ctx.getImageData(0, 0, 32, 24).data;
        let sum = 0, sq = 0, n = 0, rs = 0, gs = 0;
        for(let i = 0; i < px.length; i += 4) {
          const y = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
          sum += y; sq += y * y; n++; rs += px[i]; gs += px[i + 1];
        }
        const mean = sum / n, std = Math.sqrt(Math.max(0, sq / n - mean * mean));
        const redness = rs / Math.max(1, gs);
        // Пороги сняты 16.12.2026 с 47 настоящих роликов. Нормальные: разброс
        // яркости 36+ (в тёмном зале тоже), красный к зелёному ≤ 1,34. Рука на
        // камере НЕ чёрная — свет просвечивает сквозь пальцы: красное пятно,
        // разброс 12–16, красный к зелёному 1,4–1,9 (два случая в тот же день
        // прошли старый порог «разброс < 10»).
        resolve(mean < 18 ? 'dark'
              : std < 22 ? 'covered'
              : (redness > 1.5 && std < 35) ? 'hand' : '');
      } catch(e) { resolve(''); }
    };
    img.onerror = () => resolve('');
    img.src = dataUrl;
  });
}

// { ok: true } — засчитываем; { ok: false, reason } — переснять
async function checkCheckinFace(frames) {
  if(!frames || !frames.length) return { ok: true };            // кадров нет — проверить нечем
  setCheckInStatus(t('att.checkingVideo'));
  const blocked = await Promise.all(frames.map(frameLooksBlocked));
  if(blocked.every(Boolean)) return { ok: false, reason: 'local:' + blocked[0] };
  try {
    const res = await Promise.race([
      sb.functions.invoke('check-face', { body: { frames: frames.map(f => f.split(',')[1]) } }),
      new Promise(r => setTimeout(() => r({ timedOut: true }), FACE_CHECK_WAIT)),
    ]);
    if(res.timedOut || res.error || !res.data?.ok) return { ok: true };  // ИИ недоступен — не мешаем
    if(res.data.face === false) return { ok: false, reason: 'ai:' + (res.data.reason || '') };
    return { ok: true };
  } catch(e) { return { ok: true }; }
}

// Возвращает 'recording' — снимаем внутри приложения; 'fallback' — открыли
// системную камеру; 'none' — не вышло ни так, ни так.
async function recordCheckinVideo() {
  checkinCameraError = null;
  if(!canRecordInApp()) { checkinCameraError = 'unsupported'; return startCheckInFallback(); }
  try {
    setCheckInStatus(t('att.cameraStarting'));
    // Фронтальная камера, небольшое разрешение: качество «видно, что это ты и
    // что ты на месте» — больше и не нужно, зато файл уезжает за секунды.
    checkinStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false,
    });
  } catch(e) {
    console.error('getUserMedia failed', e);
    checkinCameraError = e?.name || 'unknown';
    setCheckInStatus('');
    return startCheckInFallback();   // не дали доступ или камеры нет — как раньше
  }
  const video = document.getElementById('checkin-preview');
  const box = document.getElementById('checkin-recorder');
  if(!video || !box) { stopCheckinStream(); return startCheckInFallback(); }
  video.srcObject = checkinStream;
  video.muted = true;
  video.playsInline = true;
  await video.play().catch(()=>{});
  box.style.display = 'flex';      // оверлей размечен флексом: центрирует превью
  setCheckInStatus('');

  const chunks = [];
  const mime = pickRecorderMime();
  try {
    checkinRecorder = new MediaRecorder(checkinStream, mime ? { mimeType: mime, videoBitsPerSecond: CHECKIN_BITRATE } : undefined);
  } catch(e) {
    console.error('MediaRecorder failed', e);
    stopCheckinStream(); box.style.display = 'none';
    return startCheckInFallback();
  }
  checkinRecorder.ondataavailable = ev => { if(ev.data && ev.data.size) chunks.push(ev.data); };
  checkinRecorder.onstop = async () => {
    stopCheckinStream();
    box.style.display = 'none';
    const type = (chunks[0] && chunks[0].type) || mime || 'video/webm';
    const blob = new Blob(chunks, { type });
    if(!blob.size) { showToast(t('att.needVideo')); return; }
    // Файл живёт только в памяти страницы — на диск телефона он не попадает
    const name = 'checkin.' + (type.includes('mp4') ? 'mp4' : 'webm');
    let file;
    try { file = new File([blob], name, { type }); }
    catch(e) { file = blob; file.name = name; }
    const done = checkinOnReady;
    checkinOnReady = null;
    if(done) await done(file);
  };
  checkinRecorder.start();
  // Кадры для проверки «видно ли лицо» — снимаем с превью прямо во время записи,
  // из готового файла их потом не на всех телефонах достанешь
  checkinFrames = [];
  [1500, 3200].forEach(ms => setTimeout(() => {
    const f = grabVideoFrame(video);
    if(f && checkinRecorder) checkinFrames.push(f);
  }, ms));

  // Обратный отсчёт: человеку видно, сколько осталось
  let left = CHECKIN_SECONDS;
  const counter = document.getElementById('checkin-countdown');
  if(counter) counter.textContent = t('att.recording', { n: left });
  checkinTimer = setInterval(() => {
    left -= 1;
    if(counter) counter.textContent = t('att.recording', { n: Math.max(0, left) });
    if(left <= 0) stopCheckinRecording();
  }, 1000);
  return 'recording';
}

function stopCheckinRecording() {
  if(checkinTimer) { clearInterval(checkinTimer); checkinTimer = null; }
  if(checkinRecorder && checkinRecorder.state !== 'inactive') checkinRecorder.stop();
  checkinRecorder = null;
}

function stopCheckinStream() {
  if(checkinTimer) { clearInterval(checkinTimer); checkinTimer = null; }
  if(checkinStream) { checkinStream.getTracks().forEach(tr => tr.stop()); checkinStream = null; }
}

// Отмена записи (кнопка «Отмена») — ничего не отправляем
function cancelCheckinRecording() {
  if(checkinRecorder) { checkinRecorder.onstop = null; if(checkinRecorder.state !== 'inactive') checkinRecorder.stop(); checkinRecorder = null; }
  stopCheckinStream();
  const box = document.getElementById('checkin-recorder');
  if(box) box.style.display = 'none';
  setCheckInStatus('');
}

// Запасной путь — системная камера. Такое видео телефон сохраняет в галерею, а
// приложение уходит в фон и на слабых телефонах не возвращается. Приход к этому
// моменту уже записан, так что потерять можно только ролик.
function startCheckInFallback() {
  const input = document.getElementById('checkin-video-file');
  if(!input) return 'none';
  input.value = '';
  input.click();
  return 'fallback';
}

// Системная камера отдаёт полноразмерное видео телефона: 4-8 МБ против 0,45 МБ
// у съёмки внутри приложения. Три таких телефона за десять дней принесли
// столько же мегабайт, сколько все остальные вместе, и месяца хватило, чтобы
// упереться в потолок бесплатного хранилища. Пережимаем прямо на телефоне:
// кадр 480 px, те же секунды, тот же битрейт — узнать человека этого хватает.
//
// Не вышло (нет MediaRecorder, видео не проигрывается, кодек не поддержан) —
// отправляем оригинал: большой ролик лучше, чем никакого.
async function shrinkCheckinVideo(file) {
  if((file.size || 0) <= CHECKIN_MAX_MB * 1048576) return file;
  if(!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) return file;
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  try {
    setCheckInStatus(t('att.shrinking'));
    video.src = url; video.muted = true; video.playsInline = true;
    await new Promise((ok, fail) => {
      video.onloadedmetadata = ok;
      video.onerror = () => fail(new Error('metadata'));
      setTimeout(() => fail(new Error('timeout')), 10000);
    });
    const w = video.videoWidth || 480, h = video.videoHeight || 360;
    const scale = Math.min(1, 480 / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(2, Math.round(w * scale));
    canvas.height = Math.max(2, Math.round(h * scale));
    const ctx = canvas.getContext('2d');
    const mime = pickRecorderMime();
    const rec = new MediaRecorder(canvas.captureStream(15),
      mime ? { mimeType: mime, videoBitsPerSecond: CHECKIN_BITRATE } : undefined);
    const chunks = [];
    rec.ondataavailable = ev => { if(ev.data && ev.data.size) chunks.push(ev.data); };
    const stopped = new Promise(ok => { rec.onstop = ok; });
    rec.start();
    await video.play().catch(()=>{});
    const until = Date.now() + CHECKIN_SECONDS * 1000;
    await new Promise(ok => {
      const draw = () => {
        try { ctx.drawImage(video, 0, 0, canvas.width, canvas.height); } catch(e) {}
        if(Date.now() >= until || video.ended) return ok();
        requestAnimationFrame(draw);
      };
      draw();
    });
    rec.stop();
    await stopped;
    const type = (chunks[0] && chunks[0].type) || mime || 'video/webm';
    const blob = new Blob(chunks, { type });
    if(!blob.size || blob.size >= file.size) return file;
    const name = 'checkin.' + (type.includes('mp4') ? 'mp4' : 'webm');
    try { return new File([blob], name, { type }); }
    catch(e) { blob.name = name; return blob; }
  } catch(e) {
    console.error('shrink failed', e);
    return file;
  } finally {
    try { video.pause(); } catch(e) {}
    URL.revokeObjectURL(url);
  }
}

// Ролик из системной камеры. Приход уже записан — ролик просто дописывается к
// нему, тем же путём, что и кнопка «Дослать видео».
async function onCheckInVideo(input) {
  const file = input.files && input.files[0];
  if(!file) return;
  if(!file.type || !file.type.startsWith('video')) { showToast(t('att.needVideo')); return; }
  const done = checkinOnReady;
  checkinOnReady = null;
  if(done) await done(await shrinkCheckinVideo(file));
}

// Постоянная строка состояния под кнопкой отметки. Всплывающая подсказка живёт
// 2,5 секунды, а загрузка видео с телефона идёт куда дольше — человек видел
// «загружаю видео», подсказка пропадала, и дальше было непонятно, идёт что-то
// или всё зависло.
function setCheckInStatus(text, kind) {
  const el = document.getElementById('checkin-status');
  if(!el) return;
  // Строка живёт на тёмной карточке смены — обычный текст наследует её белый,
  // «плохой» берёт светло-красный: тёмно-красный на тёмном фоне не читался
  el.style.color = kind === 'bad' ? '#ff9b9b' : '';
  el.textContent = text || '';
}

// Догружаем видео к уже записанной отметке. Возвращает true, если долетело.
// Триггер в базе разрешает дописать checkin_video, только пока он пустой
// (миграция 2026-08-06_attach_checkin_video.sql).
//
// Снятый ролик живёт только в памяти вкладки: не ушёл — и его больше нет.
// Раньше мы запоминали лишь будущий адрес файла, и если файл до хранилища так
// и не долетел, запись просто забывалась — 22.09 так пропало видео Дооса.
// Теперь до подтверждения от хранилища держим на телефоне сам ролик и досылаем
// его при следующем открытии приложения или как только вернётся сеть.
//
// localStorage для файла не годится — там строки и пять мегабайт на всё,
// поэтому ролик лежит в IndexedDB, а маленькая пометка (какая отметка, какой
// адрес, когда) остаётся в localStorage: её читать дешевле и синхронно.
const PENDING_VIDEO_KEY = 'slon_pending_checkin_video';
const PENDING_DB = 'slon-checkin';
const PENDING_STORE = 'video';
const PENDING_KEY = 'current';     // отложенный ролик всегда один: отметка в день

function pendingStore(mode) {
  return new Promise((ok, fail) => {
    if(!window.indexedDB) return fail(new Error('нет IndexedDB'));
    const req = indexedDB.open(PENDING_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if(!db.objectStoreNames.contains(PENDING_STORE)) db.createObjectStore(PENDING_STORE);
    };
    req.onsuccess = () => {
      const db = req.result;
      try { ok({ db, store: db.transaction(PENDING_STORE, mode).objectStore(PENDING_STORE) }); }
      catch(e) { db.close(); fail(e); }
    };
    req.onerror = () => fail(req.error || new Error('IndexedDB'));
  });
}

// Три обёртки ниже отвечают «получилось/не получилось» и наружу не бросают:
// хранилище на телефоне может быть закрыто настройками браузера, и ломать
// из-за этого отметку нельзя.
async function pendingVideoSave(rec) {
  try {
    const { db, store } = await pendingStore('readwrite');
    await new Promise((ok, fail) => { const r = store.put(rec, PENDING_KEY); r.onsuccess = ok; r.onerror = () => fail(r.error); });
    db.close();
    return true;
  } catch(e) { console.warn('ролик не удалось отложить', e); return false; }
}
async function pendingVideoLoad() {
  try {
    const { db, store } = await pendingStore('readonly');
    const rec = await new Promise((ok, fail) => { const r = store.get(PENDING_KEY); r.onsuccess = () => ok(r.result); r.onerror = () => fail(r.error); });
    db.close();
    return rec || null;
  } catch(e) { return null; }
}
async function pendingVideoDrop() {
  try {
    const { db, store } = await pendingStore('readwrite');
    await new Promise((ok) => { const r = store.delete(PENDING_KEY); r.onsuccess = ok; r.onerror = ok; });
    db.close();
  } catch(e) { /* нечего чистить */ }
}

// Пометку и файл кладём ДО отправки. Самый обидный случай — не обрыв, а
// выгрузка приложения ровно между «файл долетел» и «ссылка записана»: так
// 31.08 потерялось видео Ибрагимова.
async function rememberPendingVideo(recordId, url, file) {
  try { localStorage.setItem(PENDING_VIDEO_KEY, JSON.stringify({ recordId, url, at: Date.now() })); } catch(e) {}
  if(!file) return false;
  return await pendingVideoSave({ recordId, url, at: Date.now(), blob: file, name: file.name || 'checkin.mp4', type: file.type || 'video/mp4' });
}
function forgetPendingVideo() {
  try { localStorage.removeItem(PENDING_VIDEO_KEY); } catch(e) {}
  pendingVideoDrop();
}

// Долетел ли файл до хранилища. Бакет публичный, так что дешевле всего
// спросить его самого. Три ответа, а не два: «нет связи» — это не «файла нет»,
// иначе на слабой сети мы бы забывали ролик, который на самом деле лежит.
async function checkinVideoUploaded(url) {
  try {
    const r = await fetch(url, { method: 'HEAD', cache: 'no-store' });
    if(r.ok) return 'yes';
    // Хранилище Supabase на отсутствующий файл отвечает 400, а не 404 (видно в
    // логах). Раньше 400 считался «нет связи», и ролик не досылался никогда.
    if(r.status === 404 || r.status === 400) return 'no';
    return 'unknown';
  } catch(e) { return 'unknown'; }
}

// Досылка идёт и при открытии главной, и по возвращении сети — два захода
// разом вполне реальны, и второй только помешает первому.
let pendingFlushing = false;

async function flushPendingCheckinVideo() {
  if(pendingFlushing) return;
  let p;
  try { p = JSON.parse(localStorage.getItem(PENDING_VIDEO_KEY) || 'null'); } catch(e) { return; }
  if(!p?.recordId || !p?.url) return;
  // Через трое суток дописывать уже некуда: смена давно закрыта.
  if(Date.now() - (p.at || 0) > 3 * 86400000) { forgetPendingVideo(); return; }
  pendingFlushing = true;
  try {
    const { data: cur } = await sb.from('attendance').select('checkin_video').eq('id', p.recordId).single();
    if(cur?.checkin_video) { forgetPendingVideo(); return; }
    const state = await checkinVideoUploaded(p.url);
    if(state === 'unknown') return;              // нет связи — вернёмся позже
    if(state === 'yes') {
      // Файл на месте, не хватало только ссылки
      await sb.from('attendance').update({ checkin_video: p.url }).eq('id', p.recordId);
      const { data: after } = await sb.from('attendance').select('checkin_video').eq('id', p.recordId).single();
      if(after?.checkin_video) forgetPendingVideo();
      return;
    }
    // Файла нет — значит в прошлый раз он не долетел. Раньше ролик на этом
    // месте забывался навсегда; теперь он лежит на телефоне, и мы отправляем
    // его заново, под новым именем.
    const kept = await pendingVideoLoad();
    if(!kept || kept.url !== p.url || !kept.blob) { forgetPendingVideo(); return; }
    let file;
    try { file = new File([kept.blob], kept.name, { type: kept.type }); }
    catch(e) { file = kept.blob; }
    await attachCheckinVideo(p.recordId, file);
  } catch(e) { /* нет связи — попробуем в следующий раз */ }
  finally { pendingFlushing = false; }
}

// Сеть вернулась — не ждём, пока человек снова откроет главную.
window.addEventListener('online', () => { flushPendingCheckinVideo(); });

// Три попытки с растущим ожиданием. Одной хватало не всегда: отметка идёт с
// улицы по мобильной связи, отправка то обрывается, то не укладывается в срок,
// а повторить её было некому — человек к этому моменту уже уходил с экрана.
const CHECKIN_UPLOAD_WAITS = [45000, 90000, 180000];

async function attachCheckinVideo(recordId, videoFile) {
  try {
    // Видео у отметки уже есть — второй файл база всё равно не примет, а в
    // хранилище он ляжет мусором. Так и копились дубли по одному на смену.
    const { data: cur } = await sb.from('attendance').select('checkin_video').eq('id', recordId).single();
    if(cur?.checkin_video) { setCheckInStatus(''); return true; }
    setCheckInStatus(t('att.uploadingVideo'));
    const ext = (f => { const p=(f.name||'').split('.'); return p.length>1?p.pop():'mp4'; })(videoFile);
    const path = `checkin-${currentProfile.employee_id}-${Date.now()}.${ext}`;
    const url = sb.storage.from('task-reports').getPublicUrl(path).data.publicUrl;
    // Адрес и сам ролик — в память телефона ДО отправки (см. rememberPendingVideo)
    const kept = await rememberPendingVideo(recordId, url, videoFile);

    let uploaded = false, reason = '', tries = 0;
    for(const wait of CHECKIN_UPLOAD_WAITS) {
      tries++;
      const res = await Promise.race([
        sb.storage.from('task-reports').upload(path, videoFile).catch(e => ({ error: e })),
        new Promise(r => setTimeout(() => r({ timedOut: true }), wait)),
      ]);
      if(!res.timedOut && !res.error) { uploaded = true; break; }
      reason = res.timedOut ? ('не дождались за ' + Math.round(wait / 1000) + ' c') : (res.error?.message || 'ошибка отправки');
      // Ждать было некогда, но долететь файл мог: спросить хранилище дёшево, а
      // без этого повтор положил бы рядом второй такой же ролик.
      if(await checkinVideoUploaded(url) === 'yes') { uploaded = true; break; }
      if(tries < CHECKIN_UPLOAD_WAITS.length) {
        setCheckInStatus(t('att.uploadRetry'));
        await new Promise(r => setTimeout(r, 2000));
      }
    }

    if(!uploaded) {
      // Память НЕ чистим: ролик лежит на телефоне и уйдёт сам — при следующем
      // открытии приложения или как только вернётся сеть.
      await logCheckinFailure({ recordId, stage: 'upload', reason, attempt: tries, bytes: videoFile.size, kept });
      const msg = kept ? t('att.videoKept') : t('att.videoLater');
      setCheckInStatus(msg, 'bad');
      showToast(msg);
      return false;
    }
    const { error } = await sb.from('attendance').update({ checkin_video: url }).eq('id', recordId);
    // Проверяем чтением: update без ошибки ещё не значит, что строка изменилась —
    // так и вышло, что файл лежал в хранилище, а в отметке было пусто.
    const { data: after } = await sb.from('attendance').select('checkin_video').eq('id', recordId).single();
    if(error || !after?.checkin_video) {
      // Файл-то долетел, не хватило только ссылки — допишем при следующем запуске
      await logCheckinFailure({ recordId, stage: 'link', reason: error?.message || 'ссылка не записалась', attempt: tries, bytes: videoFile.size, kept });
      setCheckInStatus(t('att.videoLater'), 'bad');
      return false;
    }
    forgetPendingVideo();
    setCheckInStatus('');
    return true;
  } catch(e) {
    logCheckinFailure({ recordId, stage: 'upload', reason: e?.message || 'сбой отправки', bytes: videoFile?.size });
    setCheckInStatus(t('att.videoLater'), 'bad');
    return false;
  }
}

// Журнал отказов. Почему в базу, а не в консоль: консоль на телефоне
// сотрудника никто не увидит, а логи Supabase живут сутки — когда 23.09
// разбирались с пропавшим видео Дооса, смотреть было уже нечего, и причину
// пришлось восстанавливать по косвенным следам.
async function logCheckinFailure(info) {
  try {
    await sb.from('checkin_video_failures').insert({
      attendance_id: info.recordId || null,
      employee_id: currentProfile?.employee_id || null,
      employee_name: currentProfile?.name || null,
      stage: info.stage,
      reason: String(info.reason || '').slice(0, 300),
      attempt: info.attempt || null,
      bytes: info.bytes || null,
      kept: !!info.kept,
      user_agent: String(navigator.userAgent || '').slice(0, 300),
    });
  } catch(e) { /* журнал не должен мешать отметке */ }
}

// Что ролик всё-таки долетел, журнал отмечает сама база — триггером на
// attendance (миграция 2026-11-01). С телефона это не получалось: журнал
// сотруднику не виден, и UPDATE молча задевал ноль строк.

async function sendResendVideo(recordId, file) {
  checkinVideoPending = true;
  try {
    const ok = await attachCheckinVideo(recordId, file);
    if(ok) { showToast(t('att.videoAttached')); }
  } finally { checkinVideoPending = false; }
  loadHome();   // и когда долетело, и когда нет: карточка покажет, что вышло
}

// Дослать видео к отметке, у которой его нет (кнопка на главном экране)
async function startResendVideo(recordId) {
  checkinOnReady = async file => {
    checkinVideoPending = true;
    try { if(!(await faceCheckPassed(file, recordId))) { checkinVideoPending = false; return; } }
    catch(e) { /* проверка не должна ломать досылку */ }
    await sendResendVideo(recordId, file);
  };
  await recordCheckinVideo();
}

// Записывает приход в базу и возвращает { rec, myShift } — или null, если не
// вышло. Видео здесь больше нет: оно снимается ПОСЛЕ отметки (см. startCheckIn)
// и дописывается в ту же строку.
async function checkIn() {
  try {
    const todayStr = businessToday(); // отметка прихода записывается на кассовый день смены
    const timeStr = getCurrentTimeStr();
    const { data: myShifts } = await sb.from('schedules').select('*').eq('date', todayStr).eq('employee_id', currentProfile.employee_id);
    const myShift = pickDayShift(myShifts);

    setCheckInStatus(t('att.savingMark'));
    // Время прихода, опоздание и штраф проставляет триггер в базе по часам
    // сервера: часы телефона можно перевести назад, и раньше это давало отметку
    // «вовремя». Клиент их больше не считает и не шлёт — только читает результат.
    const { data: rec, error: attErr } = await sb.from('attendance').insert({
      employee_id: currentProfile.employee_id, user_id: currentUser.id,
      user_name: currentProfile?.name || currentUser?.email,
      date: todayStr, check_in_time: timeStr,
      filial: myShift?.filial || currentFilial
    }).select().single();
    if(attErr) {
      const msg = attErr.code === '23505' ? t('att.already') : t('common.error') + attErr.message;
      setCheckInStatus(msg, 'bad'); showToast(msg);
      if(attErr.code === '23505') loadHome();   // отметка всё-таки есть — покажем её
      return null;
    }

    const lateMin = Number(rec?.late_minutes) || 0;
    const penalty = Number(rec?.penalty) || 0;
    const isLate = !!rec?.is_late;
    const timeIn = rec?.check_in_time || timeStr;

    showToast(isLate ? t('att.lateToast',{min:lateMin,pen:formatNum(penalty)}) : t('att.onTimeToast'));

    // Уведомляем вверх по иерархии: старшие по цеху + все управляющие (и владелец)
    try {
      const me = await checkinWho();
      const myLevel = (typeof JOB_TITLE_LEVEL !== 'undefined' ? (JOB_TITLE_LEVEL[me?.role]||0) : 0);
      const lateTxt = isLate ? `⏰ опоздал ${lateMin} мин · штраф ${formatNum(penalty)} сум` : 'вовремя';
      const msg = `🎥 <b>Отметка прихода</b>\n\n👤 ${tgEscape(me?.name||currentProfile?.name||'')} · ${tgEscape(me?.role||'')}\n🕐 Пришёл в ${timeIn} — ${lateTxt}\n📍 ${getFilialName(myShift?.filial||currentFilial)}`;
      if(me?.department) await notifyDeptSeniors(me.department, myLevel, msg, 'checkin'); // старшим по цеху — все отметки
      if(isLate) await notifyAdminsAll(msg, 'late');                                       // управляющим — только опоздания
    } catch(e) { console.error('notify checkin', e); }

    // Карточка сразу показывает «✅ Пришёл в HH:MM» — человек видит, что приход
    // засчитан, ДО того как открылась камера. Ждём отрисовки: дальше поверх неё
    // ляжет окно съёмки, и порядок не должен зависеть от скорости запросов.
    await loadHome();
    return { rec, myShift };
  } catch(e) {
    setCheckInStatus(t('common.error')+e.message, 'bad'); showToast(t('common.error')+e.message);
    return null;
  }
}

// Кто отмечается — нужно для адресации уведомлений старшим по цеху
async function checkinWho() {
  const { data } = await sb.from('employees').select('department,role,name').eq('id', currentProfile.employee_id).single();
  return data;
}

// Камеру в приложении открыть не дали, а без видео отметки теперь нет.
// Старшим это важно знать сразу: человек на месте, но отметиться может не
// суметь — и нужно понять, что чинить на его телефоне.
async function notifyCheckinCameraFail() {
  try {
    const { data: myShifts } = await sb.from('schedules').select('*').eq('date', businessToday()).eq('employee_id', currentProfile.employee_id);
    const myShift = pickDayShift(myShifts);
    const me = await checkinWho();
    const myLevel = (typeof JOB_TITLE_LEVEL !== 'undefined' ? (JOB_TITLE_LEVEL[me?.role]||0) : 0);
    // Что именно чинить на телефоне — иначе сообщение читают и ничего не делают
    const why = checkinCameraError === 'NotAllowedError'
      ? 'Камере запрещён доступ. Настройки телефона → Приложения → Slon → Разрешения → Камера.'
      : checkinCameraError === 'unsupported'
      ? 'На телефоне старая сборка приложения — она снимать внутри не умеет. Нужно переустановить APK.'
      : 'Камера в приложении не открылась.';
    const msg = `⚠️ <b>Не открылась камера при отметке</b>\n\n👤 ${tgEscape(me?.name||currentProfile?.name||'')} · ${tgEscape(me?.role||'')}\n🕐 ${getCurrentTimeStr()}\n📍 ${getFilialName(myShift?.filial||currentFilial)}\n\n${tgEscape(why)}`;
    if(me?.department) await notifyDeptSeniors(me.department, myLevel, msg, 'checkin');
    await notifyAdminsAll(msg, 'checkin');
  } catch(e) { console.error('notify no video', e); }
}

// Отметки ухода больше нет — решение владельца. Колонка check_out_time в базе
// осталась вместе со старыми записями, но приложение её не пишет и не
// показывает: смена считается по графику, а не по нажатию кнопки в конце дня.

