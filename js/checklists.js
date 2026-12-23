// CHECKLISTS
let currentChecklistType = null;
let currentChecklistLog = null;
let currentChecklistDept = null;
let currentChecklistTemplate = null; // текущий шаблон — чтобы не запрашивать его на каждую галочку
let clSaveTimer = null;              // таймер отложенного сохранения (даёт отметить пачку галочек)
let clSaving = false;               // идёт ли сейчас запись (чтобы не было гонки/дублей)
let clNotified = false;             // отправляли ли уже уведомление о выполнении
let clTemplates = { dept: null, list: [] }; // шаблоны открытого отдела — вкладки переключаются без запроса за ними
let clLoadSeq = 0;                  // номер загрузки: ответ устаревшей не рисуем поверх новой
let clBaseline = [];                // items_done на момент загрузки — для безопасного слияния с чужими правками

// «Менеджеры» — с 03.11.2026: свои чек-листы смены (открытие, контроль, отчёт)
const CHECKLIST_DEPTS = ['Официанты','Бармены','Кальянные мастера','Повара','Менеджеры'];
const CHECKLIST_DEPT_ICONS = {'Официанты':'🍽️','Бармены':'🍹','Кальянные мастера':'💨','Повара':'👨‍🍳','Менеджеры':'📋'};

// Инициализация экрана чек-листов: определяем отдел и строим вкладки
async function initChecklistScreen() {
  if(checklistsPaused()) {
    ++clLoadSeq;                   // ответ, который ещё в пути, поверх заглушки не рисуем
    stopChecklistPolling(); unsubscribeChecklistRealtime();
    document.getElementById('checklist-date').textContent = '';
    document.getElementById('checklist-dept-switcher').style.display = 'none';
    document.getElementById('checklist-tabs').innerHTML = '';
    document.getElementById('checklist-content').innerHTML =
      `<div class="empty"><div class="empty-icon">🛠️</div><div class="empty-text">${t('cl.paused')}</div></div>`;
    return;
  }
  document.getElementById('checklist-date').textContent = fmtLocale(new Date(businessToday()), {weekday:'long', day:'numeric', month:'long'});
  const canSeeAll = canEditData() || isBoss();

  // Отдел по умолчанию — свой у сотрудника
  let myDept = null;
  if(currentProfile?.employee_id) {
    myDept = await myDepartment();   // из уже загруженной карточки, без запроса
  }
  if(!currentChecklistDept) currentChecklistDept = myDept || 'Официанты';

  // Переключатель отделов — только для руководства
  const deptSwitcher = document.getElementById('checklist-dept-switcher');
  if(canSeeAll) {
    deptSwitcher.style.display = 'flex';
    deptSwitcher.innerHTML = CHECKLIST_DEPTS.map(d=>`<button onclick="switchChecklistDept('${d}')" class="chip${d===currentChecklistDept?' on':''}">${CHECKLIST_DEPT_ICONS[d]||''} ${d}</button>`).join('');
  } else {
    deptSwitcher.style.display = 'none';
    currentChecklistDept = myDept || 'Официанты';
  }

  await buildChecklistTabs();
}

function switchChecklistDept(dept) {
  currentChecklistDept = dept;
  currentChecklistType = null; // сбросим тип, выберется первый доступный
  initChecklistScreen();
}

// Строим вкладки типов чек-листов для выбранного отдела
async function buildChecklistTabs() {
  const tabsEl = document.getElementById('checklist-tabs');
  const content = document.getElementById('checklist-content');
  const seq = ++clLoadSeq;
  const dept = currentChecklistDept;
  // Прежний список убираем сразу: галочка, нажатая на нём во время загрузки, потерялась бы
  content.innerHTML = `<div class="loading">${t('common.loading')}</div>`;
  try {
    await flushChecklistSave();   // раньше чтения, иначе прочитаем строку без своих последних отметок
    // Шаблоны и отметки дня — одновременно. Раньше шли по очереди, а шаблон
    // запрашивался дважды: на мобильном интернете это и были «лаги».
    const [tplRes, logRes] = await Promise.all([
      sb.from('checklist_templates').select('*').eq('department', dept).eq('is_active', true).order('id'),
      sb.from('checklist_logs').select('*').eq('date', businessToday()).eq('filial', currentFilial).order('id'),
    ]);
    if(seq !== clLoadSeq) return;
    // Ошибка сети — это ошибка, а не «чек-листов нет» и не «ничего не отмечено»
    if(tplRes.error) throw tplRes.error;
    if(logRes.error) throw logRes.error;
    const templates = tplRes.data;
    clTemplates = { dept, list: templates || [] };
    if(!templates || templates.length===0) {
      tabsEl.innerHTML = '';
      content.innerHTML = `<div class="empty"><div class="empty-icon">☑️</div><div class="empty-text">${t('cl.noneForDept',{dept:currentChecklistDept})}</div></div>`;
      return;
    }
    // Если текущий тип не входит в список — берём первый
    if(!currentChecklistType || !templates.find(t=>t.type===currentChecklistType)) {
      currentChecklistType = templates[0].type;
    }
    renderChecklistTabs();
    await loadChecklist(currentChecklistType, logRes.data || []);
  } catch(e) {
    if(seq !== clLoadSeq) return;
    content.innerHTML = `<div class="empty"><div class="empty-text">${t('cl.loadErr')}</div></div>`;
  }
}

function renderChecklistTabs() {
  document.getElementById('checklist-tabs').innerHTML = clTemplates.list.map(t=>`<button onclick="switchChecklistTab('${escJsAttr(t.type)}')" class="chip${t.type===currentChecklistType?' on':''}">${escapeHtml(t.name)}</button>`).join('');
}

async function switchChecklistTab(type, btn) {
  currentChecklistType = type;
  if(clTemplates.dept !== currentChecklistDept) return buildChecklistTabs();
  renderChecklistTabs();
  await loadChecklist(type);
}

// dayLogs — отметки дня, если их только что прочитали вместе с шаблонами
async function loadChecklist(type, dayLogs) {
  const seq = ++clLoadSeq;
  const content = document.getElementById('checklist-content');
  content.innerHTML = `<div class="loading">${t('common.loading')}</div>`;
  if(!dayLogs) await flushChecklistSave(); // досохраняем отметки предыдущего чек-листа перед перерисовкой
  if(seq !== clLoadSeq) return;
  document.getElementById('checklist-date').textContent = fmtLocale(new Date(businessToday()), {weekday:'long', day:'numeric', month:'long'});

  try {
    // Get template
    let templates = clTemplates.dept === currentChecklistDept ? clTemplates.list.filter(x => x.type === type) : [];
    if(!templates.length) {
      const res = await sb.from('checklist_templates').select('*').eq('type', type).eq('department', currentChecklistDept).eq('is_active', true);
      if(seq !== clLoadSeq) return;
      if(res.error) throw res.error;
      templates = res.data;
    }
    if(!templates || templates.length===0) { content.innerHTML=`<div class="empty"><div class="empty-icon">☑️</div><div class="empty-text">${t('cl.notFound')}</div></div>`; return; }
    const template = templates[0];
    const items = template.items;

    // Общий чек-лист на отдел/смену: берём лог по (шаблон + дата + филиал), без привязки к пользователю.
    // Если из-за старых персональных записей строк несколько — берём самую заполненную.
    // Кассовый день, а НЕ календарный: смена идёт до ~03:00, и чек-лист закрытия,
    // заполненный после полуночи, относится к дню НАЧАЛА смены. Так же считает
    // проверка просрочки в базе (business_today) — даты обязаны совпадать.
    const todayStr = businessToday();
    let logs = dayLogs && dayLogs.filter(l => l.template_id === template.id);
    if(!logs) {
      const res = await sb.from('checklist_logs')
        .select('*')
        .eq('template_id', template.id)
        .eq('date', todayStr)
        .eq('filial', currentFilial)
        .order('id');
      if(seq !== clLoadSeq) return;
      if(res.error) throw res.error;   // иначе заполненный лист показался бы пустым
      logs = res.data;
    }
    currentChecklistTemplate = template; // запоминаем вместе с отметками, чтобы toggle не лез в базу за total

    currentChecklistLog = (logs && logs.length)
      ? logs.reduce((a,b)=> ((b.items_done?.length||0) > (a.items_done?.length||0) ? b : a), logs[0])
      : null;
    clBaseline = (currentChecklistLog?.items_done || []).slice();
    clNotified = !!currentChecklistLog?.completed; // не слать повторное уведомление, если уже выполнен
    const donItems = currentChecklistLog?.items_done || [];
    const itemsBy = currentChecklistLog?.items_by || {};
    const itemsMedia = currentChecklistLog?.items_media || {};

    // Group by section
    const sections = {};
    items.forEach(item => {
      if(!sections[item.section]) sections[item.section] = [];
      sections[item.section].push(item);
    });

    const doneCount = donItems.length;
    const totalCount = items.length;
    const pct = totalCount ? Math.round(doneCount/totalCount*100) : 0;

    let html = '';
    
    // Progress
    html += `<div class="card">
      <div class="card-title">${escapeHtml(template.name)}</div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
        <span style="font-size:13px;color:var(--text-muted)" id="cl-progress-count">${t('cl.doneOf',{done:doneCount,total:totalCount})}</span>
        <span style="font-size:18px;font-weight:700;color:${pct===100?'#3B6D11':'var(--gold-dark)'}" id="cl-progress-pct">${pct}%</span>
      </div>
      <div class="progress-track"><div class="progress-fill" id="cl-progress-fill" style="width:${pct}%"></div></div>
      <div id="cl-progress-banner" style="text-align:center;margin-top:10px;font-size:13px;color:#3B6D11;font-weight:500;display:${pct===100?'block':'none'}">${t('cl.completed')}</div>
    </div>`;

    // Sections
    Object.entries(sections).forEach(([section, sItems]) => {
      html += `<div class="section-label">${section}</div><div class="card" style="padding:10px 14px">`;
      sItems.forEach(item => {
        const isDone = donItems.includes(item.id);
        // Прикреплять к пункту больше нельзя — фото идут одним блоком в конце.
        // Но у старых смен фото лежат по пунктам, и открыть их надо: по ним
        // разбирают спорные случаи через неделю после смены.
        const mediaArr = clMediaList(itemsMedia[item.id]);
        const mediaSection = mediaArr.length
          ? `<button class="report-btn done-report" onclick="event.stopPropagation();viewChecklistItemMedia(${item.id})">📸 ${t('cl.watch',{n:mediaArr.length})}</button>`
          : '';
        const byName = itemsBy[item.id];
        html += `<div class="task-row" id="cl-row-${item.id}" onclick="toggleChecklistItem(${item.id}, ${template.id}, '${todayStr}')">
          <div class="check ${isDone?'done':''}"></div>
          <div class="task-body">
            <div class="task-text" style="${isDone?'text-decoration:line-through;color:var(--text-muted)':''}">${escapeHtml(item.text)}</div>
            <div class="cl-by" id="cl-by-${item.id}" style="font-size:11px;color:var(--text-muted);${isDone&&byName?'':'display:none'}">✓ ${byName?escapeHtml(byName):''}</div>
            ${mediaSection}
          </div>
        </div>`;
      });
      html += '</div>';
    });

    html += '<div id="cl-zones-block"></div>';
    html += checklistMediaBlock(template.id);

    content.innerHTML = html;
    if(typeof renderChecklistZones === 'function') renderChecklistZones(template);
    subscribeChecklistRealtime(template.id, todayStr); // мгновенная синхронизация (realtime)
    startChecklistPolling();                            // запасной опрос, если realtime отвалится
  } catch(e) { console.error(e); if(seq === clLoadSeq) content.innerHTML=`<div class="loading">${t('cl.loadErrShort')}</div>`; }
}

// Живое обновление общего чек-листа. Основной путь — Supabase Realtime (мгновенно),
// плюс редкий опрос как запасной вариант, если realtime-канал отвалится.
let clPollInterval = null;
let clRealtimeChannel = null;

function startChecklistPolling() {
  stopChecklistPolling();
  clPollInterval = setInterval(pollChecklist, 8000); // фолбэк на случай обрыва realtime
}
function stopChecklistPolling() { if(clPollInterval) { clearInterval(clPollInterval); clPollInterval = null; } }

// Мгновенные обновления через realtime-подписку на строки этого чек-листа (по template_id),
// дальше проверяем дату/филиал на клиенте (realtime-фильтр поддерживает только одно условие).
function subscribeChecklistRealtime(templateId, dateStr) {
  unsubscribeChecklistRealtime();
  try {
    clRealtimeChannel = sb.channel('cl-' + templateId + '-' + currentFilial + '-' + dateStr)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'checklist_logs', filter: 'template_id=eq.' + templateId }, (payload) => {
        const row = payload.new;
        if(!row || row.date !== dateStr || row.filial !== currentFilial) return;
        applyRemoteChecklist(row.items_done, row.items_by, row.completed, row.id);
      })
      .subscribe();
  } catch(e) { /* realtime недоступен — работает поллинг-фолбэк */ }
}
function unsubscribeChecklistRealtime() {
  if(clRealtimeChannel) { try { sb.removeChannel(clRealtimeChannel); } catch(e) {} clRealtimeChannel = null; }
}

async function pollChecklist() {
  const active = document.getElementById('screen-checklist')?.classList.contains('active');
  if(!active) { stopChecklistPolling(); unsubscribeChecklistRealtime(); return; }
  if(clSaving || clSaveTimer) return;
  if(!currentChecklistLog?.id || !currentChecklistTemplate) return;
  const local = currentChecklistLog.items_done || [];
  const dirty = local.length !== clBaseline.length || local.some(x => !clBaseline.includes(x));
  if(dirty) return;
  try {
    const { data: srv } = await sb.from('checklist_logs').select('items_done,items_by,completed').eq('id', currentChecklistLog.id).single();
    if(srv) applyRemoteChecklist(srv.items_done, srv.items_by, srv.completed, currentChecklistLog.id);
  } catch(e) { /* тихо */ }
}

// Применить удалённое состояние (от realtime или опроса), не затирая несохранённые свои галочки
function applyRemoteChecklist(srvDone, itemsBy, completed, id) {
  if(clSaving || clSaveTimer) return;                 // идут мои правки — не трогаем
  if(!currentChecklistTemplate) return;
  const local = currentChecklistLog?.items_done || [];
  const dirty = local.length !== clBaseline.length || local.some(x => !clBaseline.includes(x));
  if(dirty) return;
  if(!currentChecklistLog) currentChecklistLog = { items_done: [], items_media: {}, items_by: {} };
  if(id) currentChecklistLog.id = id;                 // подхватываем id, если лог только что создали
  srvDone = srvDone || [];
  const changed = srvDone.length !== clBaseline.length || srvDone.some(x => !clBaseline.includes(x));
  if(!changed) return;                                // ничего нового (в т.ч. эхо своего сохранения)
  applyChecklistState(srvDone, itemsBy || {});
  currentChecklistLog.items_done = srvDone.slice();
  currentChecklistLog.items_by = itemsBy || {};
  currentChecklistLog.completed = completed;
  clBaseline = srvDone.slice();
  clNotified = !!completed;
}

// Применить состояние (галочки + кто отметил + прогресс) к уже отрисованному чек-листу
function applyChecklistState(doneItems, itemsBy) {
  const items = currentChecklistTemplate?.items || [];
  items.forEach(item => {
    const isDone = doneItems.includes(item.id);
    const row = document.getElementById('cl-row-' + item.id);
    if(row) {
      const check = row.querySelector('.check');
      const text = row.querySelector('.task-text');
      if(check) check.classList.toggle('done', isDone);
      if(text) text.style.cssText = isDone ? 'text-decoration:line-through;color:var(--text-muted)' : '';
    }
    const by = document.getElementById('cl-by-' + item.id);
    if(by) {
      const n = itemsBy[item.id];
      by.textContent = '✓ ' + (isDone && n ? n : '');
      by.style.display = (isDone && n) ? '' : 'none';
    }
  });
  updateChecklistProgress(doneItems.length);
}

// CHECKLIST MEDIA ATTACHMENTS
let clMediaFiles = [];

// Один пункт может хранить как один старый объект {url,type}, так и массив —
// приводим к массиву, чтобы остальной код работал единообразно.
function clMediaList(m) {
  if(!m) return [];
  return Array.isArray(m) ? m : [m];
}

// Блок фото в конце списка. Фотографируют не пункт, а зал: один снимок
// закрывает сразу несколько строк, поэтому и место у фото одно — общее.
function checklistMediaBlock(templateId) {
  const arr = clMediaList(currentChecklistLog?.media);
  const thumbs = arr.map((m, i) => m.type === 'video'
    ? `<video src="${escapeHtml(m.url)}" preload="metadata" onclick="viewChecklistMedia(${i})" style="width:74px;height:74px;border-radius:10px;object-fit:cover;cursor:pointer;background:#000"></video>`
    : `<img src="${escapeHtml(m.url)}" loading="lazy" decoding="async" onclick="viewChecklistMedia(${i})" style="width:74px;height:74px;border-radius:10px;object-fit:cover;cursor:pointer">`
  ).join('');

  return `<div class="section-label">${t('cl.photoSection')}</div>
    <div class="card">
      ${arr.length
        ? `<div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px">${thumbs}</div>`
        : `<div style="font-size:13px;color:var(--text-muted);margin-bottom:12px">${t('cl.photoEmpty')}</div>`}
      <button onclick="openChecklistMediaModal(${templateId})" style="width:100%;background:var(--surface-2);color:var(--text-primary);border:1px solid var(--border);border-radius:10px;padding:12px;font-size:14px;font-weight:600;cursor:pointer">
        ${arr.length ? '➕ ' + t('cl.photoAddMore') : '📷 ' + t('cl.photoAdd')}
      </button>
    </div>`;
}

function openChecklistMediaModal(templateId) {
  document.getElementById('cl-media-template-id').value = templateId;
  document.getElementById('cl-media-preview').innerHTML = '';
  document.getElementById('cl-media-file').value = '';
  document.getElementById('cl-media-camera').value = '';
  clMediaFiles = [];
  openModal('modal-checklist-media');
}

// Просмотр общих фото чек-листа, начиная с выбранного
function viewChecklistMedia(startIndex) {
  const arr = clMediaList(currentChecklistLog?.media);
  if(!arr.length) return;
  const ordered = arr.slice(startIndex).concat(arr.slice(0, startIndex));
  const content = document.getElementById('view-report-content');
  content.innerHTML = `<div style="display:flex;flex-direction:column;gap:12px">` + ordered.map(m =>
    m.type === 'video'
      ? `<video src="${escapeHtml(m.url)}" controls preload="none" style="width:100%;border-radius:12px"></video>`
      : `<img src="${escapeHtml(m.url)}" loading="lazy" decoding="async" style="width:100%;border-radius:12px" onclick="viewReport('${escJsAttr(m.url)}','image')">`
  ).join('') + `</div>`;
  openModal('modal-view-report');
}

// Выбор из галереи и съёмка — два разных поля, и добавляют они к одному списку:
// «выбрал три из галереи, потом доснял четвёртое» не должно стирать первые три.
// Поле обнуляем сразу, иначе повторный выбор того же файла не вызовет onchange.
function previewChecklistMedia(input) {
  clMediaFiles = clMediaFiles.concat(Array.from(input.files || []));
  input.value = '';
  renderChecklistMediaPreview();
}

function clearChecklistMedia() {
  clMediaFiles = [];
  renderChecklistMediaPreview();
}

function renderChecklistMediaPreview() {
  const preview = document.getElementById('cl-media-preview');
  if(!clMediaFiles.length) { preview.innerHTML = ''; return; }
  preview.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--text-muted);margin-top:8px">
         <span>${t('cl.photoChosen',{n:clMediaFiles.length})}</span>
         <button onclick="clearChecklistMedia()" style="background:none;border:none;color:var(--gold-dark);font-size:12px;font-weight:600;cursor:pointer;padding:2px 4px">${t('cl.photoClear')}</button>
       </div>`;
  renderMediaThumbs(preview, clMediaFiles);
}

// Просмотр всех фото/видео, прикреплённых к пункту
function viewChecklistItemMedia(itemId) {
  const arr = clMediaList((currentChecklistLog?.items_media || {})[itemId]);
  const content = document.getElementById('view-report-content');
  content.innerHTML = `<div style="display:flex;flex-direction:column;gap:12px">` + arr.map(m =>
    m.type==='video'
      ? `<video src="${escapeHtml(m.url)}" controls preload="none" style="width:100%;border-radius:12px"></video>`
      : `<img src="${escapeHtml(m.url)}" loading="lazy" decoding="async" style="width:100%;border-radius:12px" onclick="viewReport('${escJsAttr(m.url)}','image')">`
  ).join('') + `</div>`;
  openModal('modal-view-report');
}

// Одна отправка за раз. Сжатие и загрузка пяти снимков занимают секунд
// десять, и всё это время кнопка оставалась живой: 24.09 официант нажал её
// трижды, в хранилище легли пятнадцать файлов вместо пяти, а в чек-листе
// появились дубли — каждая отправка дописывала свои снимки к тому списку,
// который видела на старте.
let clMediaBusy = false;

async function uploadChecklistMedia() {
  if(clMediaBusy) return;
  const templateId = document.getElementById('cl-media-template-id').value;
  if(!clMediaFiles.length) return showToast(t('cl.selectFile'));

  clMediaBusy = true;
  // Гасим и саму кнопку: человек должен видеть, что нажатие принято, а не
  // гадать, сработало ли оно.
  const sendBtn = document.getElementById('cl-media-send');
  if(sendBtn) { sendBtn.disabled = true; sendBtn.style.opacity = '0.55'; }

  const bar = document.getElementById('cl-media-uploading-bar');
  const total = clMediaFiles.length;
  const setBar = (msg) => { bar.textContent = msg; };
  const hideBar = () => { bar.style.display = 'none'; setBar(t('common.uploadingFile')); };
  bar.style.display = 'block';

  try {
    // Сжимаем по очереди, отправляем разом.
    //
    // По очереди — потому что декодирование двенадцатимегапиксельного снимка
    // держит в памяти под полсотни мегабайт, и три штуки сразу кладут слабый
    // телефон. Разом — потому что узкое место здесь не процессор, а мобильный
    // интернет: три файла, отправленные по очереди, ждут три раза подряд.
    // Именно это и выглядело как «фото грузятся вечно».
    const prepared = [];
    for(let i=0; i<clMediaFiles.length; i++) {
      const file = clMediaFiles[i];
      const isVideo = file.type.startsWith('video');
      setBar(t('cl.preparing', { i: i+1, n: total }));
      // Снимок в чек-листе — доказательство, а не витрина: 1024 px хватает,
      // чтобы разглядеть, вымыт ли стол, а весит он вдвое меньше прежнего 1280.
      const fileToUpload = isVideo ? file : await compressImage(file, 1024, 0.62);
      const ext = (fileToUpload.type.startsWith('image') ? 'jpg' : (file.name.split('.').pop() || 'bin'));
      // Не сжалось — причина едет вместе со снимком (поле raw), см. compressImage
      const raw = !isVideo && fileToUpload === file ? compressImage.lastFail : '';
      prepared.push({ file: fileToUpload, isVideo, raw, path: `checklist-${templateId}-${Date.now()}-${i}.${ext}` });
    }

    // Повторы и старые снимки не блокируем, а тихо сообщаем владельцу после
    // отправки (js/photo-dup.js). Сотрудник ничего не видит.
    const insp = await inspectPhotos(prepared.map((p, i) => ({ file: clMediaFiles[i], blob: p.isVideo ? null : p.file })));

    setBar(total > 1 ? t('cl.uploadingN', { n: total }) : t('common.uploadingFile'));
    const results = await Promise.all(prepared.map(async p => {
      // cacheControl — чтобы просмотр уже загруженного фото не тянул его заново:
      // файл под этим именем никогда не меняется.
      const { error } = await sb.storage.from('task-reports')
        .upload(p.path, p.file, { contentType: p.file.type || undefined, cacheControl: '31536000' });
      return Object.assign({}, p, { error });
    }));
    const failed = results.find(r => r.error);
    if(failed) { showToast(t('common.uploadErr') + failed.error.message); hideBar(); return; }

    const uploaded = results.map(r => Object.assign({
      url: sb.storage.from('task-reports').getPublicUrl(r.path).data.publicUrl,
      type: r.isVideo ? 'video' : 'image',
    }, r.raw ? { raw: r.raw } : {}));

    // Сначала дописываем отложенные галочки. Иначе они терялись: ниже идёт запись
    // строки и перезагрузка экрана, а отметки ждут своей очереди ещё полсекунды.
    await flushChecklistSave();

    // Дописываем к уже прикреплённым (не затираем то, что сняли до нас)
    const media = clMediaList(currentChecklistLog?.media).concat(uploaded);

    // Проверять надо именно id: при свежем чек-листе объект уже создан галочками,
    // но записи в базе ещё нет, и update уходил в никуда с id = undefined.
    if(currentChecklistLog?.id) {
      // Склейку делает база: телефон шлёт ТОЛЬКО свои новые снимки.
      // Раньше он присылал весь список целиком, и двое, нажавшие
      // «Прикрепить» в одну секунду с разных телефонов, затирали фото
      // друг друга — выживал тот, кто записал последним.
      const { data: merged, error: upErr } = await sb.rpc('checklist_media_append',
        { p_id: currentChecklistLog.id, p_media: uploaded });
      if(upErr) throw upErr;
      currentChecklistLog.media = merged || media;
    } else {
      const dateStr = businessToday();
      // Отметки берём локальные — раньше сюда уходил пустой список и стирал их
      const localDone = currentChecklistLog?.items_done || [];
      const localBy = currentChecklistLog?.items_by || {};
      const { data: newLog, error: insErr } = await sb.from('checklist_logs').insert({
        template_id: templateId, date: dateStr, user_id: currentUser.id,
        user_name: currentProfile?.name || currentUser?.email,
        items_done: localDone, items_by: localBy, media, filial: currentFilial
      }).select().single();
      if(insErr) {
        if(insErr.code !== '23505') throw insErr;
        // строку уже создал коллега — дописываем фото в неё, не теряя ни его
        // галочек, ни его снимков: списки склеиваем, а не заменяем
        const { data: ex } = await sb.from('checklist_logs').select('*')
          .eq('template_id', templateId).eq('date', dateStr).eq('filial', currentFilial).limit(1).single();
        if(!ex) throw insErr;
        const { data: merged2, error: e2 } = await sb.rpc('checklist_media_append',
          { p_id: ex.id, p_media: uploaded });
        if(e2) throw e2;
        currentChecklistLog = Object.assign({}, ex,
          { media: merged2 || clMediaList(ex.media).concat(uploaded) });
      } else if(newLog) {
        currentChecklistLog = newLog;
      }
      clBaseline = (currentChecklistLog?.items_done || []).slice();
    }

    afterPhotosSent(insp, uploaded.map(u => u.url), 'checklist');
    hideBar();
    closeModal('modal-checklist-media');
    showToast(uploaded.length>1 ? t('cl.photosAttached',{n:uploaded.length}) : t('cl.photoAttached'));
    loadChecklist(currentChecklistType);
  } catch(e) { hideBar(); showToast(t('common.error')+e.message); }
  finally {
    clMediaBusy = false;
    if(sendBtn) { sendBtn.disabled = false; sendBtn.style.opacity = ''; }
  }
}

// Клик по пункту: мгновенно обновляем интерфейс, а запись в базу — в фоне (с задержкой),
// чтобы можно было отметить сразу несколько пунктов без перезагрузки экрана.
function toggleChecklistItem(itemId, templateId, date) {
  if(isBoss()) return showToast(t('cl.observerMarks'));
  const donItems = currentChecklistLog?.items_done ? currentChecklistLog.items_done.slice() : [];
  const idx = donItems.indexOf(itemId);
  const nowDone = idx === -1;
  if(nowDone) donItems.push(itemId); else donItems.splice(idx, 1);

  const myName = currentProfile?.name || currentUser?.email || '—';
  // локальное состояние
  if(!currentChecklistLog) currentChecklistLog = { items_done: donItems, items_media: {}, items_by: {} };
  else currentChecklistLog.items_done = donItems;
  if(!currentChecklistLog.items_by) currentChecklistLog.items_by = {};
  if(nowDone) currentChecklistLog.items_by[itemId] = myName; else delete currentChecklistLog.items_by[itemId];

  // мгновенно перерисовываем только эту строку и прогресс — без полной перезагрузки
  const row = document.getElementById('cl-row-' + itemId);
  if(row) {
    const check = row.querySelector('.check');
    const text = row.querySelector('.task-text');
    if(check) check.classList.toggle('done', nowDone);
    if(text) text.style.cssText = nowDone ? 'text-decoration:line-through;color:var(--text-muted)' : '';
  }
  const by = document.getElementById('cl-by-' + itemId);
  if(by) { by.textContent = '✓ ' + (nowDone ? myName : ''); by.style.display = nowDone ? '' : 'none'; }
  updateChecklistProgress(donItems.length);

  scheduleChecklistSave(templateId, date);
}

function updateChecklistProgress(doneCount) {
  const total = currentChecklistTemplate?.items?.length || 0;
  const pct = total ? Math.round(doneCount / total * 100) : 0;
  const c = document.getElementById('cl-progress-count');
  const p = document.getElementById('cl-progress-pct');
  const f = document.getElementById('cl-progress-fill');
  const banner = document.getElementById('cl-progress-banner');
  if(c) c.textContent = t('cl.doneOf',{done:doneCount,total});
  if(p) { p.textContent = pct + '%'; p.style.color = pct === 100 ? '#3B6D11' : 'var(--gold-dark)'; }
  if(f) f.style.width = pct + '%';
  if(banner) banner.style.display = pct === 100 ? 'block' : 'none';
}

function scheduleChecklistSave(templateId, date) {
  if(clSaveTimer) clearTimeout(clSaveTimer);
  // Таймер обязательно обнуляем при срабатывании: пока он «висит» непустым,
  // фоновая синхронизация считает, что идут правки, и не обновляет чек-лист.
  clSaveTimer = setTimeout(() => { clSaveTimer = null; saveChecklistNow(templateId, date); }, 500);
}

// Немедленно сохранить отложенные отметки (вызывается при уходе/смене чек-листа)
async function flushChecklistSave() {
  if(clSaveTimer) { clearTimeout(clSaveTimer); clSaveTimer = null; await saveChecklistNow(); }
  // Если запись уже шла, saveChecklistNow сразу вернётся, не дождавшись её. Ждём здесь,
  // иначе вызывающий (загрузка фото, смена чек-листа) продолжит поверх незаконченной записи.
  for(let i = 0; i < 40 && clSaving; i++) await new Promise(r => setTimeout(r, 50));
}

async function saveChecklistNow(templateId, date) {
  templateId = templateId || currentChecklistTemplate?.id;
  date = date || businessToday();
  if(!currentChecklistLog || !currentChecklistTemplate) return;
  if(clSaving) { scheduleChecklistSave(templateId, date); return; } // идёт запись — повторим позже
  clSaving = true;
  try {
    const total = currentChecklistTemplate?.items?.length || 0;
    const myName = currentProfile?.name || currentUser?.email || '—';
    const local = currentChecklistLog.items_done || [];
    // мои изменения относительно состояния на момент загрузки/прошлого сохранения
    const added = local.filter(x => !clBaseline.includes(x));
    const removed = clBaseline.filter(x => !local.includes(x));

    // если id ещё нет — вдруг общий лог уже создал кто-то другой; используем его
    if(!currentChecklistLog.id) {
      const { data: ex } = await sb.from('checklist_logs').select('id')
        .eq('template_id', templateId).eq('date', date).eq('filial', currentFilial).order('id').limit(1);
      if(ex && ex.length) currentChecklistLog.id = ex[0].id;
    }

    let merged, mergedBy;
    if(currentChecklistLog.id) {
      // сливаем свои правки со свежим состоянием строки (чтобы не затереть чужие галочки)
      const { data: srv } = await sb.from('checklist_logs').select('items_done,items_by').eq('id', currentChecklistLog.id).single();
      merged = (srv?.items_done || local).slice();
      added.forEach(x => { if(!merged.includes(x)) merged.push(x); });
      merged = merged.filter(x => !removed.includes(x));
      mergedBy = Object.assign({}, srv?.items_by || {});
      added.forEach(x => { mergedBy[x] = myName; });
      removed.forEach(x => { delete mergedBy[x]; });
      const completed = total > 0 && merged.length === total;
      // .select() обязателен: без него не видно ни ошибки, ни того, что строка не нашлась.
      // Раньше обе ситуации проходили молча — галочки «сохранялись» и слетали при перезагрузке.
      const { data: upd, error: updErr } = await sb.from('checklist_logs')
        .update({ items_done: merged, items_by: mergedBy, completed, user_name: myName })
        .eq('id', currentChecklistLog.id).select('id');
      if(updErr) throw updErr;
      if(!upd || upd.length === 0) {
        // Строки с таким id больше нет (удалили, сменили филиал, протухла сессия) —
        // не теряем отметки: сбрасываем id и заходим ещё раз через обычный путь,
        // который сам решит, создать запись или подхватить чужую.
        console.warn('checklist update matched no row, id=', currentChecklistLog.id);
        currentChecklistLog.id = null;
        scheduleChecklistSave(templateId, date);
        return;
      }
      currentChecklistLog.completed = completed;
      _handleChecklistDone(completed, date);
    } else {
      merged = local.slice();
      mergedBy = {}; merged.forEach(x => { mergedBy[x] = myName; });
      const completed = total > 0 && merged.length === total;
      const { data: newLog, error } = await sb.from('checklist_logs').insert({
        template_id: templateId, date, user_id: currentUser.id, user_name: myName,
        items_done: merged, items_by: mergedBy, completed, filial: currentFilial
      }).select('id').single();
      if(error) {
        // 23505 — строку на этот чек-лист/день уже создал коллега (уникальный индекс).
        // Не ругаемся, а подхватываем её и досохраняем свои отметки следующим проходом.
        if(error.code === '23505') {
          const { data: ex } = await sb.from('checklist_logs').select('id')
            .eq('template_id', templateId).eq('date', date).eq('filial', currentFilial).limit(1);
          if(ex && ex.length) {
            currentChecklistLog.id = ex[0].id;
            scheduleChecklistSave(templateId, date);
            return;
          }
        }
        throw error;
      }
      if(newLog) currentChecklistLog.id = newLog.id;
      _handleChecklistDone(completed, date);
    }
    // Пока шла запись, человек мог отметить ещё пункты. Раньше их тут просто
    // затирало результатом, собранным ДО начала записи: галочки на экране
    // оставались, а в памяти исчезали — и следующий тап откатывал шкалу назад.
    const nowLocal = currentChecklistLog.items_done || [];
    const addedMeanwhile   = nowLocal.filter(x => !local.includes(x));
    const removedMeanwhile = local.filter(x => !nowLocal.includes(x));

    let finalDone = merged.slice();
    addedMeanwhile.forEach(x => { if(!finalDone.includes(x)) finalDone.push(x); });
    finalDone = finalDone.filter(x => !removedMeanwhile.includes(x));

    const finalBy = Object.assign({}, mergedBy);
    addedMeanwhile.forEach(x => { finalBy[x] = (currentChecklistLog.items_by || {})[x] || myName; });
    removedMeanwhile.forEach(x => { delete finalBy[x]; });

    currentChecklistLog.items_done = finalDone;
    currentChecklistLog.items_by = finalBy;
    // База — это то, что реально лежит в базе. Отметки, сделанные во время записи,
    // остаются «несохранёнными» и уйдут следующим проходом.
    clBaseline = merged.slice();
    if(addedMeanwhile.length || removedMeanwhile.length) scheduleChecklistSave(templateId, date);
  } catch(e) {
    console.error(e);
    showToast(t('cl.saveErr') + e.message);
  } finally {
    clSaving = false;
  }
}

// Уведомление о выполнении общего чек-листа (один раз на смену)
function _handleChecklistDone(completed, date) {
  if(completed && !clNotified) {
    clNotified = true;
    // Название берём из шаблона: прежний короткий список знал только зал,
    // и бар/кухня/кальянная уходили в уведомление с пустым названием.
    const clName = currentChecklistTemplate?.name || currentChecklistType || '';
    // Кто отмечал и сколько пунктов — раньше имён в уведомлении не было вовсе
    const counts = {};
    Object.values(currentChecklistLog?.items_by || {}).forEach(n => { if(n) counts[n] = (counts[n] || 0) + 1; });
    const who = Object.entries(counts).sort((a,b)=>b[1]-a[1])
      .map(([n,c]) => `${tgEscape(n)} — ${c}`).join('\n');
    const msg = `☑️ <b>Чек-лист выполнен</b>\n\n📋 ${tgEscape(clName)} · ${tgEscape(currentChecklistDept||'')}\n📅 ${date}\n\n👤 <b>Кто отмечал:</b>\n${who || '—'}`;
    // Старшие по цеху + все управляющие (и владелец) — вверх по иерархии
    if(typeof notifyDeptSeniors === 'function' && currentChecklistDept) notifyDeptSeniors(currentChecklistDept, 1, msg, 'checklist_done');
    if(typeof notifyAdminsAll === 'function') notifyAdminsAll(msg + `\n\nОткрой приложение: https://slon-app.vercel.app`, 'checklist_done');
    else notifyAdmin(msg);
  }
  if(!completed) clNotified = false;
}

// Set today as default date
document.addEventListener('DOMContentLoaded',()=>{
  const schDate = document.getElementById('sch-date');
  if(schDate) schDate.value = today();
});

// Досохраняем отложенные отметки чек-листа при сворачивании/закрытии вкладки
// и отключаем живую синхронизацию, чтобы не держать канал/опрос впустую.
document.addEventListener('visibilitychange', () => {
  if(document.hidden) { flushChecklistSave(); stopChecklistPolling(); unsubscribeChecklistRealtime(); }
});
window.addEventListener('pagehide', () => { flushChecklistSave(); stopChecklistPolling(); unsubscribeChecklistRealtime(); });


// ===== СРОКИ СДАЧИ ЧЕК-ЛИСТОВ (руководство) =====
// Просрочку на час ловит база (pg_cron → checklist_check_overdue), здесь только настройка.

let cldTemplates = [];

async function openChecklistDeadlines() {
  if(!canEditData()) return showToast(t('common.observerMode'));
  openModal('modal-checklist-deadlines');
  const list = document.getElementById('cld-list');
  list.innerHTML = `<div class="loading">${t('common.loading')}</div>`;
  try {
    const { data, error } = await sb.from('checklist_templates')
      .select('id,name,department,due_time,owner_shift_start').eq('is_active', true).order('department').order('name');
    if(error) throw error;
    cldTemplates = data || [];
    const byDept = {};
    cldTemplates.forEach(x => { (byDept[x.department || '—'] = byDept[x.department || '—'] || []).push(x); });
    list.innerHTML = Object.keys(byDept).map(dept => `
      <div style="margin-bottom:14px">
        <div style="font-size:12px;font-weight:700;color:var(--text-muted);margin-bottom:6px">${DEPT_ICONS[dept]||'👥'} ${escapeHtml(dept)}</div>
        ${byDept[dept].map(x => `
          <div style="background:var(--surface-2);border-radius:10px;padding:10px;margin-bottom:8px">
            <div style="font-size:13px;font-weight:600;color:var(--text-primary);margin-bottom:8px">${escapeHtml(x.name)}</div>
            <div style="display:flex;gap:8px">
              <label style="flex:1">
                <span style="font-size:11px;color:var(--text-muted)">${t('cld.due')}</span>
                <input class="form-input cld-due" data-id="${x.id}" type="time" value="${(x.due_time||'').slice(0,5)}" style="margin:2px 0 0">
              </label>
              <label style="flex:1">
                <span style="font-size:11px;color:var(--text-muted)">${t('cld.owner')}</span>
                <input class="form-input cld-owner" data-id="${x.id}" type="time" value="${(x.owner_shift_start||'').slice(0,5)}" style="margin:2px 0 0">
              </label>
            </div>
          </div>`).join('')}
      </div>`).join('');
    loadChecklistMisses();
  } catch(e) {
    list.innerHTML = `<div class="empty"><div class="empty-text">${t('cld.loadErr')}</div></div>`;
  }
}

async function saveChecklistDeadlines() {
  if(!canEditData()) return showToast(t('common.observerMode'));
  const val = el => { const v = el.value.trim(); return v ? v : null; };
  const updates = Array.from(document.querySelectorAll('.cld-due')).map(due => {
    const id = Number(due.dataset.id);
    const owner = document.querySelector(`.cld-owner[data-id="${id}"]`);
    return { id, due_time: val(due), owner_shift_start: owner ? val(owner) : null };
  });
  try {
    for(const u of updates) {
      const before = cldTemplates.find(x => x.id === u.id) || {};
      const same = (before.due_time||'').slice(0,5) === (u.due_time||'')
                && (before.owner_shift_start||'').slice(0,5) === (u.owner_shift_start||'');
      if(same) continue; // не трогаем то, что не меняли
      const { error } = await sb.from('checklist_templates')
        .update({ due_time: u.due_time, owner_shift_start: u.owner_shift_start }).eq('id', u.id);
      if(error) return showToast(t('common.error')+error.message);
    }
    showToast(t('cld.saved'));
    closeModal('modal-checklist-deadlines');
  } catch(e) { showToast(t('common.error')+e.message); }
}

// В базе у невыполнения лежит начало смены, а сдать можно час после него —
// в журнале показываем именно этот, наказуемый срок. Те же тексты в
// уведомлениях правит миграция 2026-09-05_checklist_deadline_wording.
function cldDeadline(due) {
  const [h, m] = String(due || '').split(':');
  if(h === undefined || m === undefined) return '';
  return String((Number(h) + 1) % 24).padStart(2, '0') + ':' + m;
}

async function loadChecklistMisses() {
  const el = document.getElementById('cld-misses');
  if(!el) return;
  try {
    const { data } = await sb.from('checklist_misses').select('*')
      .eq('filial', currentFilial).order('date', {ascending:false}).order('id', {ascending:false}).limit(20);
    if(!data || data.length === 0) {
      el.innerHTML = `<div style="font-size:12px;color:var(--text-muted);padding:6px 2px">${t('cld.noMisses')}</div>`;
      return;
    }
    el.innerHTML = data.map(m => `
      <div class="list-item" style="align-items:flex-start">
        <div class="item-info">
          <div class="item-name" style="font-size:13px">${escapeHtml(m.template_name||'')}</div>
          <div class="item-sub">${fmtLocale(new Date(m.date),{day:'numeric',month:'short'})} · ${t('cld.wasDue',{time:cldDeadline(m.due_time)})}</div>
          <div class="item-sub">${escapeHtml(m.employee_names||t('cld.nobody'))}${m.points_given>0?` · <span style="color:#A13C3C">${t('cld.pointsGiven',{n:m.points_given})}</span>`:''}</div>
        </div>
        <span onclick="deleteChecklistMiss(${m.id})" style="color:#A32D2D;cursor:pointer;font-weight:700">✕</span>
      </div>`).join('');
  } catch(e) { el.innerHTML = ''; }
}

// Снять ошибочное невыполнение. Штрафной балл, если он был, снимается отдельно
// на экране «Проценты» → «Баллы» — там видно, кому именно он стоит.
async function deleteChecklistMiss(id) {
  if(!canEditData()) return;
  if(!await confirmDialog(t('cld.removeMiss'))) return;
  const { error } = await sb.from('checklist_misses').delete().eq('id', id);
  if(error) return showToast(t('common.error')+error.message);
  loadChecklistMisses();
}
