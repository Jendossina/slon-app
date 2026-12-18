// Supabase Edge Function: send-telegram
// Токен бота берётся из секрета TG_TOKEN (Supabase -> Edge Functions -> Secrets),
// в коде его быть не должно.

// Альбом одному человеку: ролики качаем байтами и заливаем (почему байтами —
// см. комментарий у ветки media ниже). Вместе с ответом Telegram возвращаем
// подписи и типы реально ушедших файлов, чтобы переслать их другим по file_id.
async function sendAlbum(token: string, chat: string, media: any[]) {
  const form = new FormData();
  form.append('chat_id', chat);
  const parts: any[] = [];
  for (let i = 0; i < Math.min(media.length, 10); i++) {
    const it = media[i];
    const file = await fetch(it.media);
    if (!file.ok) continue;                      // ролик удалён по сроку хранения
    const name = `file${i}`;
    form.append(name, await file.blob(), `${name}.${it.type === 'photo' ? 'jpg' : 'mp4'}`);
    parts.push({ type: it.type || 'video', media: `attach://${name}`, caption: it.caption, parse_mode: 'HTML' });
  }
  if (!parts.length) return { ok: false, description: 'нечего отправлять' };
  form.append('media', JSON.stringify(parts));
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMediaGroup`, { method: 'POST', body: form });
  const data = await r.json();
  return { ...data, captions: parts.map(p => p.caption), types: parts.map(p => p.type) };
}

Deno.serve(async (req)=>{
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
        'Access-Control-Allow-Methods': 'POST, OPTIONS'
      }
    });
  }
  try {
    const body = await req.text();
    const { chat_id, chat_ids, text, media, document: doc, filename, probe } = JSON.parse(body);
    const TG_TOKEN = Deno.env.get("TG_TOKEN");
    // probe — проверить, может ли бот писать в этот чат, ничего не отправляя:
    // «печатает…» на секунду. Нужна, чтобы после рассылки найти тех, кому она не
    // дошла (заблокировал бота, удалил чат), не присылая остальным второй раз.
    if (probe) {
      const pr = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendChatAction`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id, action: 'typing' }),
      });
      return new Response(JSON.stringify(await pr.json()), {
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
      });
    }

    // doc — файл по ссылке (сейчас это APK из релизов GitHub). Отправляем
    // документом, потому что скачивание APK браузером на части телефонов молча
    // застревает: полоска доходит до 100%, а файла на устройстве нет (браузер
    // внутри Telegram кладёт его в своё хранилище, MIUI режет установку из
    // неизвестных источников). Файл в чате ставится нажатием и этих преград не
    // знает. Качаем байтами: GitHub отвечает редиректом на подписанный адрес,
    // и Telegram по такой ссылке файл забрать не может.
    const DOC_HOSTS = ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'];
    if (doc) {
      let host = '';
      try { host = new URL(String(doc)).hostname; } catch (_e) { /* адрес разберём ниже */ }
      if (!DOC_HOSTS.includes(host)) {
        // Иначе бот превратился бы в пересыльщик любых файлов кому угодно:
        // функция открыта, токен в ней свой
        return new Response(JSON.stringify({ ok: false, description: 'посторонний адрес файла' }), {
          status: 400, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
        });
      }
      const file = await fetch(String(doc));
      if (!file.ok) {
        return new Response(JSON.stringify({ ok: false, description: `файл не скачался: ${file.status}` }), {
          status: 502, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
        });
      }
      const form = new FormData();
      form.append('chat_id', String(chat_id));
      form.append('document', await file.blob(), String(filename || 'file.apk'));
      if (text) { form.append('caption', text); form.append('parse_mode', 'HTML'); }
      const docRes = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendDocument`, {
        method: 'POST', body: form,
      });
      return new Response(JSON.stringify(await docRes.json()), {
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
      });
    }

    // media — альбом видео (дайджест прихода): до 10 роликов одним сообщением,
    // подпись у каждого своя.
    //
    // Файлы отдаём БАЙТАМИ, а не ссылкой. Ссылку Telegram скачать не может:
    // хранилище стоит за Cloudflare, и его фетчер получает отлуп — приходит
    // «Wrong file identifier/HTTP URL specified». Ролик весит около полумегабайта,
    // так что прогнать его через функцию дешевле, чем городить обходы.
    //
    // chat_ids — один альбом нескольким людям (дайджест в 16:00). Ролики
    // качаем и заливаем в Telegram ОДИН раз, первому, остальным шлём уже
    // загруженное по file_id. 18.12.2026 дайджест слал 12 отдельных запросов,
    // каждый заново качал и заливал те же ролики, всё шло одновременно в одном
    // воркере, и через 150 с платформа его убила (546): альбомы не дошли почти
    // никому. Один альбом в одиночку уходит секунд за 9.
    const chatList: string[] = Array.isArray(chat_ids) && chat_ids.length
      ? chat_ids.map(String) : (chat_id != null ? [String(chat_id)] : []);
    if (Array.isArray(media) && media.length && chatList.length > 1) {
      const first = await sendAlbum(TG_TOKEN!, chatList[0], media);
      const results = [first];
      // file_id из ответа: у видео — video.file_id, у фото — самое крупное
      const ids = first?.ok ? first.result.map((m: any) =>
        m.video?.file_id || (m.photo ? m.photo[m.photo.length - 1].file_id : null)) : [];
      const captions = first?.ok ? first.captions : [];
      for (const chat of chatList.slice(1)) {
        if (!first?.ok || ids.some((x: string | null) => !x)) {
          results.push(await sendAlbum(TG_TOKEN!, chat, media));   // запасной путь: заливаем заново
          continue;
        }
        const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMediaGroup`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chat, media: ids.map((id: string, i: number) => ({
            type: first.types[i], media: id, caption: captions[i], parse_mode: 'HTML' })) }),
        });
        results.push(await r.json());
      }
      return new Response(JSON.stringify({ ok: results.every((r: any) => r?.ok), results }), {
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
      });
    }

    if (Array.isArray(media) && media.length) {
      const form = new FormData();
      form.append('chat_id', chatList[0] ?? String(chat_id));
      const parts = [];
      for (let i = 0; i < Math.min(media.length, 10); i++) {
        const it = media[i];
        const file = await fetch(it.media);
        if (!file.ok) continue;                    // ролик удалён по сроку хранения — пропускаем
        const name = `file${i}`;
        // Фото тоже бывают (повторные фото в отчётах — альбом «было/стало»)
        form.append(name, await file.blob(), `${name}.${it.type === 'photo' ? 'jpg' : 'mp4'}`);
        parts.push({ type: it.type || 'video', media: `attach://${name}`,
                     caption: it.caption, parse_mode: 'HTML' });
      }
      if (!parts.length) {
        return new Response(JSON.stringify({ ok: false, description: 'нечего отправлять' }), {
          headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
        });
      }
      form.append('media', JSON.stringify(parts));
      const albumRes = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMediaGroup`, {
        method: 'POST', body: form,
      });
      return new Response(JSON.stringify(await albumRes.json()), {
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
      });
    }

    if (chatList.length > 1) {
      const results = [];
      for (const chat of chatList) {
        const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chat, text, parse_mode: 'HTML' }),
        });
        results.push(await r.json());
      }
      return new Response(JSON.stringify({ ok: results.every((r: any) => r?.ok), results }), {
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
      });
    }

    const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ chat_id: chatList[0] ?? chat_id, text, parse_mode: 'HTML' })
    });
    const data = await res.json();
    return new Response(JSON.stringify(data), {
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*'
      }
    });
  } catch (e) {
    return new Response(JSON.stringify({
      error: e.message
    }), {
      status: 400,
      headers: {
        'Access-Control-Allow-Origin': '*'
      }
    });
  }
});
