// Досчитать отпечатки фото чек-листов, отправленных до появления защиты от
// повторов (js/photo-dup.js). Без этого первые две недели проходили бы старые
// снимки, которые ещё лежат у сотрудников в галереях.
//
// Отпечаток считается в настоящем Chromium (Playwright) тем же кодом
// photoFingerprint из js/photo-dup.js, что и на телефонах, — иначе отпечатки
// разошлись бы на разнице в уменьшении картинки.
//
// Запуск: node scripts/backfill-fingerprints.mjs [дней=16]
// Токен — .supabase-pat (как у apply-migration.mjs). Уже занесённые фото
// (по url) пропускаются, так что запускать повторно безопасно.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAT = (process.env.SUPABASE_PAT || fs.readFileSync(path.join(ROOT, '.supabase-pat'), 'utf8')).trim();
const DAYS = Number(process.argv[2]) || 16;

async function sql(query) {
  const r = await fetch('https://api.supabase.com/v1/projects/omeomdkurvtvirhfkffu/database/query', {
    method: 'POST', headers: { Authorization: 'Bearer ' + PAT, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  const j = await r.json();
  if(!r.ok) throw new Error(r.status + ' ' + JSON.stringify(j));
  return j;
}

const rows = await sql(`
  with m as (
    select l.filial, l.user_name, l.created_at, e.value as v from checklist_logs l
      cross join lateral jsonb_array_elements(case when jsonb_typeof(l.media)='array' then l.media else '[]'::jsonb end) e
     where l.date > current_date - ${DAYS}
    union all
    select l.filial, l.user_name, l.created_at, x.value from checklist_logs l
      cross join lateral jsonb_each(coalesce(l.items_media,'{}'::jsonb)) im
      cross join lateral jsonb_array_elements(case when jsonb_typeof(im.value)='array' then im.value else jsonb_build_array(im.value) end) x
     where l.date > current_date - ${DAYS}
  )
  select distinct on (v->>'url') v->>'url' as url, filial, user_name, created_at from m
   where coalesce(v->>'type','image') = 'image' and v->>'url' like '%/task-reports/%'
     and not exists (select 1 from media_fingerprints f where f.url = v->>'url')`);
console.log(`Фото без отпечатка: ${rows.length}`);
if(!rows.length) process.exit(0);

const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent('<html><body></body></html>');
await page.addScriptTag({ content:
  'function loadOrientedImage(b){return createImageBitmap(b)}\nfunction t(k){return k}\n'
  + fs.readFileSync(path.join(ROOT, 'js', 'photo-dup.js'), 'utf8') });

const done = [];
let gone = 0;
for(let i = 0; i < rows.length; i += 8) {
  const part = rows.slice(i, i + 8);
  const hashes = await page.evaluate(async (urls) => Promise.all(urls.map(async (u) => {
    try {
      const r = await fetch(u);
      if(!r.ok) return null;                 // файл уже убран уборкой
      return await photoFingerprint(await r.blob());
    } catch(e) { return null; }
  })), part.map(r => r.url));
  part.forEach((r, k) => { if(hashes[k]) done.push({ ...r, hash: hashes[k] }); else gone++; });
  process.stdout.write(`\r${Math.min(i + 8, rows.length)}/${rows.length}`);
}
await browser.close();
console.log(`\nПосчитано: ${done.length}, файлов уже нет: ${gone}`);

const q = s => s == null ? 'null' : `'${String(s).replace(/'/g, "''")}'`;
for(let i = 0; i < done.length; i += 200) {
  const values = done.slice(i, i + 200).map(r =>
    `(('x' || ${q(r.hash)})::bit(256), ${q(r.url)}, 'checklist', ${q(r.filial)}, ${q(r.user_name)}, ${q(r.created_at)}::timestamptz)`).join(',\n');
  await sql(`insert into media_fingerprints (hash, url, kind, filial, user_name, created_at) values ${values}`);
}
console.log('✅ Отпечатки занесены.');
