// ===== Фотоотчёт по зонам с проверкой ИИ =====
// У чек-листа могут быть зоны («Барная стойка», «Холодильник»): у каждой
// эталонное фото и что проверять. Сотрудник снимает зону — функция check-zone
// сравнивает снимок с эталоном и говорит, что доделать. Итог видят все, кто
// открывает чек-лист, в том числе менеджер; на дашборде — сводка за период.
//
// Это подсказка, а не замок: чек-лист закрывается и без проверки, штрафов за
// неё нет (решение владельца 15.12.2026). Зоны свои у каждого филиала.
//
// Снимаем только камерой, без галереи: отчёт — это то, что сейчас, а не
// вчерашний удачный кадр.

let clZones = [];
let clZoneBusy = null;     // id зоны, которую сейчас проверяет ИИ
let clZonePending = null;  // id зоны, для которой открыта камера

async function renderChecklistZones(template) {
  const el = document.getElementById('cl-zones-block');
  if(!el) return;
  if(!canSeeZones()) { el.innerHTML = ''; return; }
  const { data } = await sb.from('checklist_zones').select('*')
    .eq('template_id', template.id).eq('filial', currentFilial).eq('is_active', true)
    .order('sort').order('id');
  // Пока ждали ответ, человек мог переключить чек-лист
  if(currentChecklistTemplate?.id !== template.id) return;
  clZones = data || [];
  drawChecklistZones();
}

// На время обкатки зоны видит и заводит только владелец (canSeeZones в core.js)
function clZoneCanEdit() { return canSeeZones(); }

function drawChecklistZones() {
  const el = document.getElementById('cl-zones-block');
  if(!el) return;
  const editBtn = clZoneCanEdit()
    ? `<button class="clz-edit" onclick="openZoneEditor()">${clZones.length ? t('clz.editBtn') : t('clz.addFirst')}</button>`
    : '';
  if(!clZones.length) { el.innerHTML = editBtn ? `<div style="margin:4px 0 12px">${editBtn}</div>` : ''; return; }

  const reps = currentChecklistLog?.zone_reports || {};
  const okCount = clZones.filter(z => reps[z.id]?.verdict === 'ok').length;
  const rows = clZones.map(z => {
    const r = reps[z.id];
    const ref = (z.ref_media || [])[0]?.url;
    const busy = clZoneBusy === z.id;
    let status = `<span class="clz-badge">${t('clz.notShot')}</span>`, details = '';
    if(r) {
      const who = r.by ? ' · ' + escapeHtml(dashShortNameSafe(r.by)) : '';
      const tries = r.attempts > 1 ? ' · ' + t('clz.attempt', { n: r.attempts }) : '';
      if(r.verdict === 'ok') status = `<span class="clz-badge ok">${t('clz.ok')}</span>`;
      else if(r.verdict === 'fix') status = `<span class="clz-badge bad">${t('clz.fix')}</span>`;
      else status = `<span class="clz-badge warn">${t('clz.retake')}</span>`;
      details = `<div class="clz-report">
          <img src="${escapeHtml(r.url)}" loading="lazy" onclick="viewReport('${escJsAttr(r.url)}','image')">
          <div>
            ${r.issues && r.issues.length ? `<ul>${r.issues.map(i => `<li>${escapeHtml(i)}</li>`).join('')}</ul>` : ''}
            ${r.comment ? `<div class="clz-comment">${escapeHtml(r.comment)}</div>` : ''}
            <div class="clz-meta">${fmtTimeSafe(r.at)}${who}${tries}</div>
          </div>
        </div>`;
    }
    const btnText = busy ? t('clz.checking') : (r ? (r.verdict === 'ok' ? t('clz.reshoot') : t('clz.shootAgain')) : t('clz.shoot'));
    const primary = !r || r.verdict !== 'ok';
    return `<div class="clz-row">
      <div class="clz-head">
        ${ref ? `<img class="clz-ref" src="${escapeHtml(ref)}" loading="lazy" onclick="viewZoneRefs(${z.id})" title="${escapeHtml(t('clz.refTitle'))}">` : ''}
        <div style="flex:1;min-width:0">
          <div class="clz-name">${escapeHtml(z.name)} ${status}</div>
          ${z.criteria ? `<div class="clz-crit">${escapeHtml(z.criteria)}</div>` : ''}
        </div>
      </div>
      ${details}
      <button class="clz-shoot${primary ? ' primary' : ''}" ${busy || clZoneBusy ? 'disabled' : ''} onclick="shootZone(${z.id})">${btnText}</button>
    </div>`;
  }).join('');

  el.innerHTML = `<div class="section-label">${t('clz.title')} · ${okCount}/${clZones.length}</div>
    <div class="card" style="padding:12px 14px">
      <div class="clz-hint">${t('clz.hint')}</div>
      ${rows}
      ${editBtn ? `<div style="margin-top:10px">${editBtn}</div>` : ''}
    </div>`;
}

// Короткое имя без зависимости от dashboard.js (он грузится позже и не у всех)
function dashShortNameSafe(full) {
  if(typeof dashShortName === 'function') return dashShortName(full);
  return String(full || '');
}
function fmtTimeSafe(iso) {
  if(!iso) return '';
  const d = new Date(iso);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function viewZoneRefs(zoneId) {
  const z = clZones.find(x => x.id === zoneId) || clZoneEdit.list.find(x => x.id === zoneId);
  if(!z) return;
  const content = document.getElementById('view-report-content');
  content.innerHTML = `<div style="font-weight:700;margin-bottom:6px">${escapeHtml(z.name)} — ${t('clz.refTitle').toLowerCase()}</div>`
    + (z.criteria ? `<div style="font-size:13px;color:var(--text-secondary);margin-bottom:10px;white-space:pre-line">${escapeHtml(z.criteria)}</div>` : '')
    + `<div style="display:flex;flex-direction:column;gap:12px">`
    + (z.ref_media || []).map(m => `<img src="${escapeHtml(m.url)}" style="width:100%;border-radius:12px">`).join('')
    + `</div>`;
  openModal('modal-view-report');
}

function zoneCameraInput() {
  let inp = document.getElementById('clz-camera');
  if(!inp) {
    inp = document.createElement('input');
    inp.type = 'file'; inp.accept = 'image/*'; inp.id = 'clz-camera';
    inp.setAttribute('capture', 'environment');
    inp.style.display = 'none';
    inp.onchange = () => {
      const f = inp.files && inp.files[0];
      inp.value = '';
      const zid = clZonePending; clZonePending = null;
      if(f && zid) checkZonePhoto(zid, f);
    };
    document.body.appendChild(inp);
  }
  return inp;
}

function shootZone(zoneId) {
  if(clZoneBusy) return;
  clZonePending = zoneId;
  zoneCameraInput().click();
}

// Строка чек-листа на сегодня нужна до проверки: итог пишется в неё.
// Сначала досохраняем отложенные галочки — они и создают строку чаще всего.
async function ensureChecklistLogId() {
  await flushChecklistSave();
  if(currentChecklistLog?.id) return currentChecklistLog.id;
  const tpl = currentChecklistTemplate;
  const date = businessToday();
  const localDone = currentChecklistLog?.items_done || [];
  const localBy = currentChecklistLog?.items_by || {};
  const total = tpl?.items?.length || 0;
  const { data, error } = await sb.from('checklist_logs').insert({
    template_id: tpl.id, date, user_id: currentUser.id,
    user_name: currentProfile?.name || currentUser?.email,
    items_done: localDone, items_by: localBy, filial: currentFilial,
    completed: total > 0 && localDone.length === total,
  }).select().single();
  if(error) {
    if(error.code !== '23505') throw error;
    // Строку уже создал коллега — берём её, свои галочки досохраним поверх
    const { data: ex } = await sb.from('checklist_logs').select('*')
      .eq('template_id', tpl.id).eq('date', date).eq('filial', currentFilial).order('id').limit(1).single();
    if(!ex) throw error;
    if(!currentChecklistLog) { currentChecklistLog = ex; clBaseline = (ex.items_done || []).slice(); }
    else {
      currentChecklistLog.id = ex.id;
      currentChecklistLog.zone_reports = ex.zone_reports;
      clBaseline = (ex.items_done || []).slice();
      scheduleChecklistSave(tpl.id, date);
    }
    return ex.id;
  }
  if(!currentChecklistLog) currentChecklistLog = data;
  else currentChecklistLog.id = data.id;
  clBaseline = localDone.slice();
  return data.id;
}

async function checkZonePhoto(zoneId, file) {
  if(clZoneBusy) return;
  const tplId = currentChecklistTemplate?.id;
  clZoneBusy = zoneId;
  drawChecklistZones();
  try {
    // 1280 px, а не 1024 как у общих фото: ИИ должен разглядеть разводы и крошки
    const img = await compressImage(file, 1280, 0.72);
    const dup = await checkPhotosNotReused([{ file, blob: img }]);
    if(!dup.ok) { await showPhotoRejected(dup.msg); return; }
    const logId = await ensureChecklistLogId();
    const path = `zone-${tplId}-${zoneId}-${Date.now()}.jpg`;
    const { error: upErr } = await sb.storage.from('task-reports')
      .upload(path, img, { contentType: img.type || 'image/jpeg', cacheControl: '31536000' });
    if(upErr) throw upErr;
    const photoUrl = sb.storage.from('task-reports').getPublicUrl(path).data.publicUrl;
    registerPhotoFingerprints(dup.hashes, [photoUrl], 'zone');

    const { data, error } = await sb.functions.invoke('check-zone', { body: { logId, zoneId, photoUrl } });
    if(error) throw error;
    if(!data?.ok) throw new Error(zoneErrText(data));
    if(currentChecklistTemplate?.id === tplId && currentChecklistLog) {
      currentChecklistLog.zone_reports = Object.assign({}, currentChecklistLog.zone_reports || {}, { [zoneId]: data.report });
    }
    const v = data.report.verdict;
    showToast(v === 'ok' ? t('clz.toastOk') : v === 'fix' ? t('clz.toastFix', { n: data.report.issues.length }) : t('clz.toastRetake'));
  } catch(e) {
    console.error(e);
    showToast(t('clz.err') + (e?.message || e));
  } finally {
    clZoneBusy = null;
    if(currentChecklistTemplate?.id === tplId) drawChecklistZones();
  }
}

function zoneErrText(d) {
  const c = d?.code;
  if(c === 'no_credit' || c === 'bad_key' || c === 'no_key') return t('clz.errService');
  if(c === 'rate_limit') return t('clz.errBusy');
  if(c === 'no_ref') return t('clz.errNoRef');
  return d?.error || t('common.error');
}

// ===== Редактор зон и эталонов (управляющий, менеджеры) =====
const clZoneEdit = { list: [], editing: null, newFiles: [], keepRefs: [] };

async function openZoneEditor() {
  if(!clZoneCanEdit()) return;
  const body = document.getElementById('clz-editor-body');
  body.innerHTML = `<div class="loading">${t('common.loading')}</div>`;
  document.getElementById('clz-editor-sub').textContent =
    `${currentChecklistTemplate?.name || ''} · ${getFilialName(currentFilial)}`;
  openModal('modal-cl-zones');
  const { data } = await sb.from('checklist_zones').select('*')
    .eq('template_id', currentChecklistTemplate.id).eq('filial', currentFilial).eq('is_active', true)
    .order('sort').order('id');
  clZoneEdit.list = data || [];
  clZoneEdit.editing = null;
  drawZoneEditorList();
}

function drawZoneEditorList() {
  const body = document.getElementById('clz-editor-body');
  body.innerHTML = `<div class="clz-hint" style="margin-bottom:10px">${t('clz.edHint')}</div>`
    + (clZoneEdit.list.length ? clZoneEdit.list.map((z, i) => `<div class="clz-ed-row">
        ${(z.ref_media || [])[0] ? `<img src="${escapeHtml(z.ref_media[0].url)}" onclick="viewZoneRefs(${z.id})">` : '<div class="clz-ed-noimg">📷</div>'}
        <div style="flex:1;min-width:0">
          <div style="font-weight:600">${escapeHtml(z.name)}</div>
          <div style="font-size:11px;color:var(--text-muted)">${t('clz.edRefs', { n: (z.ref_media || []).length })}</div>
        </div>
        <button onclick="moveZone(${i},-1)" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button onclick="editZone(${z.id})">✏️</button>
      </div>`).join('') : `<div style="font-size:13px;color:var(--text-muted);margin-bottom:10px">${t('clz.edEmpty')}</div>`)
    + `<button class="btn btn-primary" style="margin-top:12px" onclick="editZone(null)">${t('clz.edAdd')}</button>`;
}

function editZone(id) {
  const z = id ? clZoneEdit.list.find(x => x.id === id) : null;
  clZoneEdit.editing = z ? z.id : 'new';
  clZoneEdit.newFiles = [];
  clZoneEdit.keepRefs = z ? (z.ref_media || []).slice() : [];
  const body = document.getElementById('clz-editor-body');
  body.innerHTML = `
    <div class="form-group"><label class="form-label">${t('clz.edName')}</label>
      <input class="form-input" id="clz-ed-name" value="${escapeHtml(z?.name || '')}" placeholder="${escapeHtml(t('clz.edNamePh'))}"></div>
    <div class="form-group"><label class="form-label">${t('clz.edCrit')}</label>
      <textarea class="form-input" id="clz-ed-crit" rows="4" style="font-family:inherit" placeholder="${escapeHtml(t('clz.edCritPh'))}">${escapeHtml(z?.criteria || '')}</textarea></div>
    <div class="form-group"><label class="form-label">${t('clz.edRefLabel')}</label>
      <div class="clz-hint" style="margin-bottom:6px">${t('clz.edRefHint')}</div>
      <div id="clz-ed-refs" class="clz-ed-refs"></div>
      <input type="file" id="clz-ed-file" accept="image/*" multiple style="display:none" onchange="addZoneRefFiles(this)">
      <input type="file" id="clz-ed-cam" accept="image/*" capture="environment" style="display:none" onchange="addZoneRefFiles(this)">
      <div style="display:flex;gap:8px;margin-top:8px">
        <button class="btn btn-secondary" style="flex:1" onclick="document.getElementById('clz-ed-file').click()">${t('cl.fromGallery')}</button>
        <button class="btn btn-secondary" style="flex:1" onclick="document.getElementById('clz-ed-cam').click()">${t('cl.fromCamera')}</button>
      </div>
    </div>
    <div class="uploading-bar" id="clz-ed-bar">${t('common.uploadingFile')}</div>
    <button class="btn btn-primary" id="clz-ed-save" onclick="saveZone()">${t('common.save')}</button>
    <div style="display:flex;gap:8px;margin-top:8px">
      <button class="btn btn-secondary" style="flex:1" onclick="drawZoneEditorList()">${t('clz.edBack')}</button>
      ${z ? `<button class="btn btn-secondary" style="flex:1;color:#a13c3c" onclick="deleteZone(${z.id})">${t('clz.edDelete')}</button>` : ''}
    </div>`;
  drawZoneRefs();
}

function drawZoneRefs() {
  const box = document.getElementById('clz-ed-refs');
  if(!box) return;
  const kept = clZoneEdit.keepRefs.map((m, i) =>
    `<div class="clz-ed-ref"><img src="${escapeHtml(m.url)}"><button onclick="dropZoneRef('keep',${i})">✕</button></div>`);
  const fresh = clZoneEdit.newFiles.map((f, i) =>
    `<div class="clz-ed-ref"><img data-new="${i}"><button onclick="dropZoneRef('new',${i})">✕</button></div>`);
  box.innerHTML = kept.concat(fresh).join('') || `<div style="font-size:12px;color:var(--text-muted)">${t('clz.edNoRef')}</div>`;
  clZoneEdit.newFiles.forEach((f, i) => {
    const img = box.querySelector(`img[data-new="${i}"]`);
    if(img) { img.src = URL.createObjectURL(f); img.onload = () => URL.revokeObjectURL(img.src); }
  });
}

function addZoneRefFiles(input) {
  const files = Array.from(input.files || []);
  input.value = '';
  const room = 3 - clZoneEdit.keepRefs.length - clZoneEdit.newFiles.length;
  if(files.length > room) showToast(t('clz.edMax3'));
  clZoneEdit.newFiles = clZoneEdit.newFiles.concat(files.slice(0, Math.max(0, room)));
  drawZoneRefs();
}

function dropZoneRef(kind, i) {
  if(kind === 'keep') clZoneEdit.keepRefs.splice(i, 1); else clZoneEdit.newFiles.splice(i, 1);
  drawZoneRefs();
}

let clZoneSaving = false;
async function saveZone() {
  if(clZoneSaving) return;
  const name = document.getElementById('clz-ed-name').value.trim();
  const criteria = document.getElementById('clz-ed-crit').value.trim();
  if(!name) return showToast(t('clz.edNeedName'));
  if(!clZoneEdit.keepRefs.length && !clZoneEdit.newFiles.length) return showToast(t('clz.edNeedRef'));
  clZoneSaving = true;
  const bar = document.getElementById('clz-ed-bar');
  const btn = document.getElementById('clz-ed-save');
  bar.style.display = 'block'; btn.disabled = true;
  try {
    const tplId = currentChecklistTemplate.id;
    const uploaded = [];
    for(let i = 0; i < clZoneEdit.newFiles.length; i++) {
      const img = await compressImage(clZoneEdit.newFiles[i], 1280, 0.75);
      const path = `checklist-ref/${tplId}-${Date.now()}-${i}.jpg`;
      const { error } = await sb.storage.from('task-reports')
        .upload(path, img, { contentType: img.type || 'image/jpeg', cacheControl: '31536000' });
      if(error) throw error;
      uploaded.push({ url: sb.storage.from('task-reports').getPublicUrl(path).data.publicUrl });
    }
    const row = { name, criteria, ref_media: clZoneEdit.keepRefs.concat(uploaded), updated_at: new Date().toISOString() };
    if(clZoneEdit.editing === 'new') {
      const sort = clZoneEdit.list.length ? Math.max(...clZoneEdit.list.map(z => z.sort || 0)) + 1 : 0;
      const { error } = await sb.from('checklist_zones').insert(Object.assign(row, { template_id: tplId, filial: currentFilial, sort }));
      if(error) throw error;
    } else {
      const { error } = await sb.from('checklist_zones').update(row).eq('id', clZoneEdit.editing);
      if(error) throw error;
    }
    showToast(t('clz.edSaved'));
    await openZoneEditor();
    renderChecklistZones(currentChecklistTemplate);
  } catch(e) { showToast(t('common.error') + (e?.message || e)); }
  finally { clZoneSaving = false; if(bar) bar.style.display = 'none'; if(btn) btn.disabled = false; }
}

// Удаляем мягко: в старых отчётах по зоне остаются итоги, и дашборду нужно её имя
async function deleteZone(id) {
  if(!await confirmDialog(t('clz.edConfirmDel'))) return;
  const { error } = await sb.from('checklist_zones').update({ is_active: false }).eq('id', id);
  if(error) return showToast(t('common.error') + error.message);
  await openZoneEditor();
  renderChecklistZones(currentChecklistTemplate);
}

async function moveZone(i, dir) {
  const L = clZoneEdit.list, j = i + dir;
  if(j < 0 || j >= L.length) return;
  [L[i], L[j]] = [L[j], L[i]];
  // Перенумеровываем всех: у старых зон sort мог совпадать
  await Promise.all(L.map((z, k) => z.sort === k ? null : sb.from('checklist_zones').update({ sort: k }).eq('id', z.id)));
  L.forEach((z, k) => { z.sort = k; });
  drawZoneEditorList();
  renderChecklistZones(currentChecklistTemplate);
}
