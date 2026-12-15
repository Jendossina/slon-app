// ===== Защита от повторно отправленных фото =====
// Владелец, 15.12.2026: «некоторые сотрудники скидывают отчёты старые,
// которые уже скидывали — сделай так, чтобы нельзя было повторно скинуть».
//
// Две проверки перед загрузкой фото чек-листа:
//
// 1. Отпечаток. Из снимка считается «отпечаток» (разностный хеш 16×16 =
//    256 бит) и сверяется в базе со всеми фото за 90 дней. Проверено на фото
//    бара Чехова 15.12.2026 (шкала из 256):
//      то же фото заново ............................. 0–1
//      то же фото, дважды пересжатое (Telegram) ...... 0–5
//      честный снимок той же полки на следующий день  от 51
//      разные зоны ................................... от 93
//    Порог 12 — с запасом в обе стороны. Не ловит обрезанное фото или
//    скриншот (33–60) — для этого вторая проверка и съёмка только камерой.
//
// 2. Время съёмки из EXIF. Фото из галереи несёт дату, когда снято; старше
//    18 часов — не сегодняшняя смена (смена 12:00–03:00, это 15 часов).
//    Нет даты (переслано через мессенджер) — решает только отпечаток.
//
// Отпечаток считается с УЖЕ сжатого снимка — того самого, что ложится в
// хранилище. Так новые фото и старые, отпечатки которых досчитаны по
// хранилищу (scripts/backfill-fingerprints.mjs), сравниваются одинаково.
// Отпечатки живут дольше самих фото (90 дней против 14): старый кадр,
// припрятанный в галерее, узнаётся и после того, как файл с сервера убран.

const PHOTO_DUP_MAX_DIST = 12;
const PHOTO_MAX_AGE_H = 18;

// Разностный хеш: картинку в 17×16 оттенков серого, каждый пиксель
// сравниваем с соседом справа. Сжимаем до 272×256 средствами браузера,
// дальше усредняем блоками 16×16 сами — так результат почти не зависит от
// того, как конкретный телефон уменьшает картинку.
async function photoFingerprint(blob) {
  const W = 272, H = 256, GW = 17, GH = 16;
  let src;
  try {
    src = await createImageBitmap(blob, { imageOrientation: 'from-image', resizeWidth: W, resizeHeight: H, resizeQuality: 'high' });
  } catch(e) {
    src = await loadOrientedImage(blob);
  }
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, W, H);
  if(src.close) src.close();
  const px = ctx.getImageData(0, 0, W, H).data;
  const g = new Float64Array(GW * GH);
  for(let y = 0; y < H; y++) {
    const gy = (y / 16) | 0;
    for(let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      g[gy * GW + ((x / 16) | 0)] += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    }
  }
  let hex = '', nib = 0, n = 0;
  for(let r = 0; r < GH; r++) {
    for(let c = 0; c < GW - 1; c++) {
      nib = (nib << 1) | (g[r * GW + c] > g[r * GW + c + 1] ? 1 : 0);
      if(++n === 4) { hex += nib.toString(16); nib = 0; n = 0; }
    }
  }
  return hex;   // 64 шестнадцатеричных знака = 256 бит
}

// Дата съёмки из EXIF (DateTimeOriginal, иначе DateTime) или null.
// Читаем только начало файла: EXIF лежит в первых килобайтах JPEG.
async function photoTakenAt(file) {
  try {
    if(!file || !/jpe?g/i.test(file.type || '')) return null;
    const v = new DataView(await file.slice(0, 196608).arrayBuffer());
    if(v.getUint16(0) !== 0xFFD8) return null;
    let p = 2;
    while(p + 4 < v.byteLength) {
      const marker = v.getUint16(p), len = v.getUint16(p + 2);
      if(marker === 0xFFE1 && v.getUint32(p + 4) === 0x45786966) return exifDate(v, p + 10);
      if((marker & 0xFF00) !== 0xFF00) return null;
      p += 2 + len;
    }
  } catch(e) { /* нечитаемый файл — без даты */ }
  return null;
}
function exifDate(v, tiff) {
  const le = v.getUint16(tiff) === 0x4949;
  const u16 = o => v.getUint16(tiff + o, le), u32 = o => v.getUint32(tiff + o, le);
  const readIfd = (off) => {
    const out = {}, n = u16(off);
    for(let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      out[u16(e)] = { type: u16(e + 2), count: u32(e + 4), val: u32(e + 8) };
    }
    return out;
  };
  const str = (t) => {
    if(!t || t.type !== 2 || t.count < 19) return null;
    let s = '';
    for(let i = 0; i < 19; i++) s += String.fromCharCode(v.getUint8(tiff + t.val + i));
    const m = s.match(/^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)$/);
    return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
  };
  const ifd0 = readIfd(u32(4));
  let d = null;
  if(ifd0[0x8769]) d = str(readIfd(ifd0[0x8769].val)[0x9003]);
  return d || str(ifd0[0x0132]);
}

// Проверка пачки перед загрузкой. items: [{ file, blob }] — исходник и то,
// что уйдёт в хранилище (видео пропускаем). Возвращает { ok, msg, hashes }.
// hashes — по одному на элемент (null у видео), нужны для регистрации после
// загрузки.
async function checkPhotosNotReused(items) {
  const hashes = [];
  for(let i = 0; i < items.length; i++) {
    const { file, blob } = items[i];
    const isImage = blob && blob.type && blob.type.startsWith('image/');
    if(!isImage) { hashes.push(null); continue; }
    const taken = await photoTakenAt(file);
    if(taken && Date.now() - taken.getTime() > PHOTO_MAX_AGE_H * 3600e3) {
      return { ok: false, index: i, msg: t('dup.oldPhoto', { n: i + 1, date: fmtDupDate(taken) }) };
    }
    let h = null;
    try { h = await photoFingerprint(blob); } catch(e) { console.warn('fingerprint failed', e); }
    // Одно и то же фото дважды в одной пачке — тоже повтор
    if(h) {
      const j = hashes.findIndex(x => x && hexDist(x, h) <= PHOTO_DUP_MAX_DIST);
      if(j >= 0) return { ok: false, index: i, msg: t('dup.sameInBatch', { a: j + 1, b: i + 1 }) };
    }
    hashes.push(h);
  }
  const list = hashes.filter(Boolean);
  if(!list.length) return { ok: true, hashes };
  const { data, error } = await sb.rpc('media_fingerprint_matches', { p_hashes: list, p_max: PHOTO_DUP_MAX_DIST });
  // Проверка не ответила — не держим человека: пропускаем, но без неё
  if(error) { console.warn('media_fingerprint_matches', error); return { ok: true, hashes }; }
  if(data && data.length) {
    const m = data[0];
    const index = hashes.indexOf(list[m.idx - 1]);
    return { ok: false, index, msg: t('dup.reused', { n: index + 1, date: fmtDupDate(new Date(m.sent_at)), who: m.user_name || '—' }) };
  }
  return { ok: true, hashes };
}

// Запомнить отпечатки отправленных фото. Ошибка не мешает отчёту.
async function registerPhotoFingerprints(hashes, urls, kind) {
  const rows = [];
  hashes.forEach((h, i) => {
    if(h) rows.push({ hash: h, url: urls[i] || null, kind, filial: currentFilial,
                      user_name: currentProfile?.name || currentUser?.email || null });
  });
  if(!rows.length) return;
  const { error } = await sb.rpc('media_fingerprint_add', { p_rows: rows });
  if(error) console.warn('media_fingerprint_add', error);
}

// Показать отказ так, чтобы его успели прочитать (тост живёт 2,5 секунды)
function showPhotoRejected(msg) {
  return confirmDialog(msg, { title: t('dup.title'), okText: t('dup.ok'), danger: false });
}

function hexDist(a, b) {
  let d = 0;
  for(let i = 0; i < a.length; i++) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while(x) { d += x & 1; x >>= 1; }
  }
  return d;
}

function fmtDupDate(d) {
  return String(d.getDate()).padStart(2, '0') + '.' + String(d.getMonth() + 1).padStart(2, '0')
    + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
