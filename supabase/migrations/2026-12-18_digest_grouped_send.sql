-- Дайджест прихода в 16:00: один запрос на группу получателей вместо одного на человека.
--
-- 18.12.2026 альбомы почти никому не дошли. Функция слала 12 отдельных запросов
-- (по одному на получателя), все одновременно; каждый заново качал и заливал в
-- Telegram те же ролики, воркер send-telegram упёрся в 150 с и был убит (546).
-- Шапки (текст) дошли, альбомы — 2 из 12.
--
-- Теперь получатели, которым положен одинаковый альбом (управляющие — весь
-- филиал; наблюдатель цеха — свой цех), собираются в группу, и уходит один
-- запрос с chat_ids: send-telegram заливает ролики один раз, остальным
-- пересылает по file_id. Учёт «кому уже ушло» (checkin_digest_notices) прежний,
-- по человеку.

create or replace function public.checkin_digest(p_part text default 'day')
returns integer
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $function$
declare
  v_day date; v_prev date; v_sent integer := 0;
  v_from text; v_to text; v_prev_from text; v_tail text;
  f text; r record; g record; v_media jsonb; v_head text; v_total integer; v_off integer;
  v_groups jsonb;
  v_fn text := 'https://omeomdkurvtvirhfkffu.supabase.co/functions/v1/send-telegram';
begin
  v_day  := public.business_today();
  v_prev := v_day - 1;

  if p_part = 'evening' then
    -- Хвост дня: только сегодняшние 16:00–19:00, вчерашнего не берём
    v_from := '16:00'; v_to := '19:00'; v_prev_from := '99:99'; v_tail := ' · вечер';
  else
    -- Всё остальное: сегодня до 16:00 плюс вчерашний хвост после 19:00
    v_from := '00:00'; v_to := '16:00'; v_prev_from := '19:00'; v_tail := '';
  end if;

  foreach f in array array['chekhov','istikbol'] loop
    v_groups := '{}'::jsonb;   -- цех ('' = все) -> массив telegram_id

    for r in
      -- Управляющие: видео смены — материал для разбора, шире не расходится
      select p.user_id, p.telegram_id, null::text as dept
        from profiles p
       where p.telegram_id is not null
         and p.role = 'admin'
         and coalesce(p.notify_prefs ->> 'checkin', 'true') <> 'false'
      union all
      -- Наблюдатель цеха: только свои люди, только филиалы, где он работает
      select p.user_id, p.telegram_id, w.department
        from dept_watchers w
        join employees e on e.id = w.employee_id
        join profiles  p on p.employee_id = e.id
       where p_part <> 'evening'
         and p.telegram_id is not null
         and coalesce(e.status, 'Активен') <> 'Уволен'
         and coalesce(p.notify_prefs ->> 'checkin', 'true') <> 'false'
         and (coalesce(array_length(e.filials, 1), 0) = 0 or f = any(e.filials))
    loop
      select count(*) into v_total
        from attendance a
       where a.filial = f
         and ((a.date = v_day  and a.check_in_time >= v_from and a.check_in_time < v_to)
           or (a.date = v_prev and a.check_in_time >= v_prev_from))
         and (r.dept is null
              or exists (select 1 from employees e2
                          where e2.id = a.employee_id and e2.department = r.dept));
      continue when v_total = 0;

      insert into checkin_digest_notices (date, part, filial, recipient, marks)
        values (v_day, p_part, f, r.user_id::text, v_total)
        on conflict (date, part, filial, recipient) do nothing;
      continue when not found;

      v_groups := jsonb_set(v_groups, array[coalesce(r.dept, '')],
        coalesce(v_groups -> coalesce(r.dept, ''), '[]'::jsonb)
          || case when coalesce(v_groups -> coalesce(r.dept, ''), '[]'::jsonb) ? r.telegram_id::text
                  then '[]'::jsonb else jsonb_build_array(r.telegram_id::text) end);
      v_sent := v_sent + 1;
    end loop;

    for g in select key as dept, value as chats from jsonb_each(v_groups) loop
      select '📹 <b>Приход · ' || (case f when 'chekhov' then 'Чехов' else 'Истикбол' end)
             || case when g.dept <> '' then ' · ' || g.dept else '' end || v_tail || '</b>' || chr(10)
             || 'Отметок: ' || count(*)
             || coalesce(chr(10) || '⚠️ Без видео: '
                  || string_agg(a.user_name, ', ') filter (where a.checkin_video is null), '')
        into v_head
        from attendance a
       where a.filial = f
         and ((a.date = v_day  and a.check_in_time >= v_from and a.check_in_time < v_to)
           or (a.date = v_prev and a.check_in_time >= v_prev_from))
         and (g.dept = ''
              or exists (select 1 from employees e3
                          where e3.id = a.employee_id and e3.department = g.dept));

      perform net.http_post(url := v_fn, timeout_milliseconds := 60000,
        headers := '{"Content-Type":"application/json"}'::jsonb,
        body := jsonb_build_object('chat_ids', g.chats, 'text', v_head));

      -- Альбом Telegram вмещает 10 роликов — шлём пачками по 10
      v_off := 0;
      loop
        select jsonb_agg(jsonb_build_object('type','video','media', x.checkin_video,
                 'caption', x.user_name || ' · ' || x.check_in_time
                            || case when x.date <> v_day then ' · ' || to_char(x.date,'DD.MM') else '' end
                            || case when x.is_late then ' · опоздание' else '' end))
          into v_media
          from (select a.user_name, a.check_in_time, a.checkin_video, a.is_late, a.date
                  from attendance a
                 where a.filial = f and a.checkin_video is not null
                   and ((a.date = v_day  and a.check_in_time >= v_from and a.check_in_time < v_to)
                     or (a.date = v_prev and a.check_in_time >= v_prev_from))
                   and (g.dept = ''
                        or exists (select 1 from employees e4
                                    where e4.id = a.employee_id and e4.department = g.dept))
                 order by a.date, a.check_in_time
                 offset v_off limit 10) x;
        exit when v_media is null;

        perform net.http_post(url := v_fn, timeout_milliseconds := 120000,
          headers := '{"Content-Type":"application/json"}'::jsonb,
          body := jsonb_build_object('chat_ids', g.chats, 'media', v_media));
        v_off := v_off + 10;
        exit when v_off > 60;   -- предохранитель от бесконечного цикла
      end loop;
    end loop;
  end loop;

  return v_sent;
end $function$;
