-- Повторные фото: не блокировать, а тихо сообщать владельцу (владелец,
-- 15.12.2026: «сигнал должен оповещать только меня, пусть сотрудники не
-- знают, что их спалили, для них всё пусть будет штатно. Я спалю, кто ещё
-- такой темой страдает, и поставим запрет»).
--
-- Сотрудник отправляет фото как обычно. Телефон сверяет отпечатки
-- (js/photo-dup.js) и, если нашёл повтор, после отправки зовёт
-- media_reuse_report: случай пишется в журнал, а владельцу в Telegram уходит
-- альбом — старое фото рядом с новым. Больше никому.

-- Кто на самом деле загрузил старое фото — из хранилища, а не из чек-листа:
-- в чек-листе записан тот, кто сохранял его последним.
drop function if exists public.media_fingerprint_matches(text[], integer);
create or replace function public.media_fingerprint_matches(p_hashes text[], p_max integer default 12)
returns table(idx integer, dist integer, sent_at timestamptz, user_name text, kind text, url text)
language sql
stable
security definer
set search_path = public, storage
as $$
  select q.idx::int, m.dist, m.sent_at, m.user_name, m.kind, m.url
    from unnest(p_hashes) with ordinality as q(h, idx)
    cross join lateral (
      select bit_count(f.hash # ('x' || q.h)::bit(256))::int as dist,
             coalesce(o.created_at, f.created_at) as sent_at,
             coalesce(p.name, f.user_name) as user_name, f.kind, f.url
        from media_fingerprints f
        left join storage.objects o
               on o.bucket_id = 'task-reports' and o.name = substring(f.url from '/task-reports/(.*)$')
        left join profiles p on p.user_id::text = coalesce(f.user_id::text, o.owner_id, o.owner::text)
       where f.created_at > now() - interval '90 days'
         and q.h ~ '^[0-9a-f]{64}$'
       order by 1, f.created_at
       limit 1
    ) m
   where m.dist <= least(greatest(p_max, 0), 40)
   order by q.idx;
$$;
revoke all on function public.media_fingerprint_matches(text[], integer) from public, anon;
grant execute on function public.media_fingerprint_matches(text[], integer) to authenticated, service_role;

create table if not exists public.media_reuse_events (
  id            bigserial primary key,
  created_at    timestamptz not null default now(),
  user_id       uuid default auth.uid(),
  user_name     text,
  filial        text,
  kind          text,            -- checklist / zone
  checklist     text,
  reason        text,            -- reused / old_photo / same_batch
  new_url       text,
  old_url       text,
  old_sent_at   timestamptz,
  old_user_name text,
  taken_at      timestamptz,     -- время съёмки из EXIF (для old_photo)
  dist          integer
);
-- Без политик: журнал читают только владелец (через сервер) и сервисные ключи
alter table public.media_reuse_events enable row level security;

create or replace function public.media_reuse_report(p_events jsonb)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_owner  constant uuid := '8d0f1022-502a-4d46-95bf-743d564ba505';
  v_fn     constant text := 'https://omeomdkurvtvirhfkffu.supabase.co/functions/v1/send-telegram';
  v_chat   text;
  v_name   text;
  v_n      int := 0;
  v_media  jsonb := '[]'::jsonb;
  v_lines  text := '';
  v_first  jsonb;
  e        jsonb;
  tz       constant text := 'Asia/Tashkent';
begin
  select coalesce(p.name, '—') into v_name from profiles p where p.user_id = auth.uid();
  v_name := coalesce(v_name, '—');
  for e in select * from jsonb_array_elements(p_events) limit 10 loop
    insert into media_reuse_events (user_name, filial, kind, checklist, reason, new_url, old_url,
                                    old_sent_at, old_user_name, taken_at, dist)
    values (v_name, e->>'filial', e->>'kind', left(e->>'checklist', 200), e->>'reason',
            e->>'new_url', e->>'old_url', (e->>'old_sent_at')::timestamptz, left(e->>'old_user_name', 200),
            (e->>'taken_at')::timestamptz, (e->>'dist')::int);
    v_n := v_n + 1;
    if v_first is null then v_first := e; end if;
    v_lines := v_lines || E'\n• ' || case e->>'reason'
      when 'reused' then 'фото уже было ' || to_char((e->>'old_sent_at')::timestamptz at time zone tz, 'DD.MM HH24:MI')
                         || coalesce(' (' || (e->>'old_user_name') || ')', '')
      when 'old_photo' then 'снято не сегодня: ' || to_char((e->>'taken_at')::timestamptz at time zone tz, 'DD.MM HH24:MI')
      else 'одно и то же фото дважды в одной отправке' end;
    -- В альбом: старое фото рядом с новым (до 5 пар, в альбоме не больше 10)
    if jsonb_array_length(v_media) <= 8 then
      if e->>'old_url' is not null and e->>'reason' = 'reused' then
        v_media := v_media || jsonb_build_object('type', 'photo', 'media', e->>'old_url');
      end if;
      if e->>'new_url' is not null then
        v_media := v_media || jsonb_build_object('type', 'photo', 'media', e->>'new_url');
      end if;
    end if;
  end loop;
  if v_n = 0 then return 0; end if;

  select telegram_id into v_chat from profiles where user_id = v_owner and telegram_id is not null;
  if v_chat is null then return v_n; end if;

  -- Подпись — на первом снимке альбома: Telegram показывает её под всем альбомом
  v_lines := '📵 <b>Повторное фото в отчёте</b>' || E'\n'
    || replace(replace(v_name, '<', '&lt;'), '>', '&gt;') || ' — '
    || replace(replace(coalesce(v_first->>'checklist', '—'), '<', '&lt;'), '>', '&gt;')
    || ', ' || case v_first->>'filial' when 'istikbol' then 'Истикбол' when 'chekhov' then 'Чехов' else coalesce(v_first->>'filial', '') end
    || E'\n' || 'Отправлено ' || to_char(now() at time zone tz, 'DD.MM HH24:MI') || ':'
    || replace(replace(v_lines, '<', '&lt;'), '>', '&gt;')
    || E'\n\n' || '<i>Сотрудник ничего не заметил: фото принято как обычно. В альбоме слева старое, справа новое.</i>';
  if jsonb_array_length(v_media) > 0 then
    v_media := jsonb_set(v_media, '{0,caption}', to_jsonb(v_lines));
    perform net.http_post(url := v_fn, headers := '{"Content-Type":"application/json"}'::jsonb,
                          body := jsonb_build_object('chat_id', v_chat, 'media', v_media));
  else
    perform net.http_post(url := v_fn, headers := '{"Content-Type":"application/json"}'::jsonb,
                          body := jsonb_build_object('chat_id', v_chat, 'text', v_lines));
  end if;
  return v_n;
end;
$$;
revoke all on function public.media_reuse_report(jsonb) from public, anon;
grant execute on function public.media_reuse_report(jsonb) to authenticated;
