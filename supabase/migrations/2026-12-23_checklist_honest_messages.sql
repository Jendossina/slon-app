-- Чек-листы: убираем ложное из сообщений (23.12.2026, решение владельца).
--
--  • «Штраф 50 000» больше не пишем и не заводим. Деньги за чек-листы не
--    удерживались ни разу: attendance_guard откатывал правку penalty из cron,
--    146 штрафов с августа остались только в checklist_penalties. Старые записи
--    там не трогаем и ни с кого не удерживаем.
--  • Ответственные — только отметившие приход. Не отметился никто — сообщение
--    получает руководство, людям ни балла, ни обвинения.
--  • Обещанные «два часа после срока» считаются от срока, а не от начала смены.
--  • Во всех сообщениях срок = начало смены + час.
-- Штрафные баллы официантам и правило «закрытие не наказываем» остаются.

CREATE OR REPLACE FUNCTION public.checklist_check_overdue()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  v_now timestamp; v_bday date; v_found integer := 0;
  t record; f text; v_due timestamp; v_deadline timestamp; v_own record; o record;
  v_miss_id bigint; v_ids bigint[]; v_names text;
  v_points integer; v_notified integer;
  v_text text; r record;
  v_fn text := 'https://omeomdkurvtvirhfkffu.supabase.co/functions/v1/send-telegram';
begin
  v_now  := now() at time zone 'Asia/Tashkent';
  v_bday := business_today();

  for t in
    select id, name, type, department, due_time, owner_shift_start
      from checklist_templates
     where is_active and due_time is not null
  loop
    -- Чек-листы закрытия не проверяем вовсе: ни невыполнения, ни штрафа, ни
    -- уведомления. Смена видит их в приложении, спрашивает менеджер.
    continue when checklist_is_closing(v_bday, t.due_time, t.owner_shift_start);

    foreach f in array array['istikbol','chekhov'] loop
      begin  -- сбой на одном чек-листе не должен ронять проверку остальных
        continue when checklist_duplicate_shift(t.id, v_bday, t.due_time, t.owner_shift_start, t.department, f);

        v_due := checklist_due_effective(v_bday, t.due_time, t.owner_shift_start, t.department, f);
        v_deadline := v_due + interval '1 hour';
        continue when v_now < v_deadline;
        -- Окно 3 часа: срок прошёл давно — молчим. Иначе включение проверки
        -- задним числом выкатит пачку наказаний за старые дедлайны.
        continue when v_now > v_deadline + interval '3 hours';

        continue when exists (
          select 1 from checklist_logs l
           where l.template_id = t.id and l.filial = f and l.date = v_bday and l.completed);

        continue when exists (
          select 1 from checklist_misses m
           where m.template_id = t.id and m.filial = f and m.date = v_bday);

        select * from checklist_owners(t.department, t.owner_shift_start, f, v_bday, v_due) into v_own;
        continue when v_own.employee_ids is null;   -- отдел сегодня не работает

        -- Отвечает тот, кто отметил приход. Не отметился никто — запись остаётся
        -- без имён, и разбирается руководство, а не люди, которых могло не быть.
        select array_agg(e.id order by e.name), string_agg(e.name, ', ' order by e.name)
          into v_ids, v_names
          from employees e
         where e.id = any(v_own.employee_ids)
           and exists (select 1 from attendance att
                        where att.employee_id = e.id and att.date = v_bday
                          and att.check_in_time is not null);

        v_points := 0; v_notified := 0;

        insert into checklist_misses (template_id, template_name, department, filial, date, due_time, employee_ids, employee_names)
        values (t.id, t.name, t.department, f, v_bday, v_due::time, coalesce(v_ids, '{}'::bigint[]), v_names)
        returning id into v_miss_id;

        for o in select e.id, e.name from employees e where e.id = any(v_ids) order by e.name
        loop
          -- Балл официантам: один на человека в день
          if t.department = 'Официанты'
             and not exists (select 1 from waiter_points wp
                              where wp.employee_id = o.id and wp.date = v_bday
                                and wp.reason = 'checklist' and wp.created_by_name = 'Автоматически') then
            insert into waiter_points (employee_id, employee_name, filial, date, category, points, reason, note, created_by_name)
            values (o.id, o.name, f, v_bday, 'discipline', 1, 'checklist',
                    t.name || ' — срок до ' || to_char(v_deadline, 'HH24:MI'), 'Автоматически');
            v_points := v_points + 1;
          end if;

        end loop;

        -- Срок называем тот, который наказуем: час с начала смены. Раньше в
        -- сообщении стояло начало смены («срок был до 11:00»), хотя сдать можно
        -- было до 12:00 — человек читал обвинение в том, чего не нарушал.
        v_text := '⚠️ <b>Чек-лист не сдан</b>' || chr(10)
               || t.name || ' · ' || (case f when 'chekhov' then 'Чехов' else 'Истикбол' end) || chr(10)
               || 'Сдать надо было до ' || to_char(v_due + interval '1 hour', 'HH24:MI')
               || ' — час с начала смены (' || to_char(v_due, 'HH24:MI') || ').' || chr(10)
               || (case when v_ids is null
                        then 'Никто из смены не отметил приход: ' || coalesce(v_own.employee_names, '—') || '.' || chr(10)
                             || 'Проверьте, вышли ли люди.'
                        else 'Ответственные: ' || v_names
                             || (case when v_points > 0 then chr(10) || 'Официантам штрафной балл: ' || v_points || '.' else '' end)
                             || chr(10) || 'Сдадите до ' || to_char(v_deadline + interval '2 hours', 'HH24:MI')
                             || ' — запись о невыполнении снимем.'
                   end);

        for r in
          -- Смена, руководство и наблюдатели цеха (dept_watchers): старшему
          -- цеха невыполнение важно знать по всем своим людям, а не только
          -- когда он сам в смене.
          select distinct p.telegram_id
            from profiles p
           where p.telegram_id is not null
             and (p.employee_id = any(v_ids)
                  or p.role = any(array['admin','manager'])
                  or exists (select 1 from dept_watchers w
                              where w.employee_id = p.employee_id
                                and w.department = t.department))
        loop
          perform net.http_post(
            url := v_fn,
            headers := '{"Content-Type":"application/json"}'::jsonb,
            body := jsonb_build_object('chat_id', r.telegram_id, 'text', v_text));
          v_notified := v_notified + 1;
        end loop;

        update checklist_misses
           set points_given = v_points, notified = v_notified
         where id = v_miss_id;
        v_found := v_found + 1;
      exception when others then
        raise warning 'checklist_check_overdue: шаблон % филиал % — %', t.id, f, sqlerrm;
      end;
    end loop;
  end loop;

  return v_found;
end $function$;

CREATE OR REPLACE FUNCTION public.checklist_forgive_late(p_grace interval DEFAULT '02:00:00'::interval)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare m record; v_done timestamp; v_due timestamp; v_freed integer := 0;
begin
  for m in
    select id, template_id, template_name, filial, date, due_time, employee_ids
      from checklist_misses
     where date >= business_today() - 3
  loop
    select (l.completed_at at time zone 'Asia/Tashkent') into v_done
      from checklist_logs l
     where l.template_id = m.template_id and l.date = m.date and l.filial = m.filial and l.completed;
    continue when v_done is null;

    -- due_time — начало смены, сдать можно ещё час. Льгота идёт от этого срока:
    -- в сообщении обещаны два часа ПОСЛЕ него, а раньше снимали только в течение одного.
    v_due := bday_ts(m.date, m.due_time) + interval '1 hour';
    continue when v_done > v_due + p_grace;

    delete from waiter_points
     where reason = 'checklist' and date = m.date and filial = m.filial
       and created_by_name = 'Автоматически'
       and employee_id = any(m.employee_ids)
       and starts_with(note, m.template_name);   -- балл за другой чек-лист того же дня не трогаем
    delete from checklist_misses where id = m.id;   -- checklist_penalties уйдут каскадом
    v_freed := v_freed + 1;
  end loop;
  return v_freed;
end $function$;

CREATE OR REPLACE FUNCTION public.checklist_remind()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  v_now timestamp; v_bday date; v_sent integer := 0;
  t record; f text; v_due timestamp; v_own record; v_ids bigint[];
  v_kind text; v_closing boolean; v_late boolean; v_text text; r record; v_n integer;
  v_fn text := 'https://omeomdkurvtvirhfkffu.supabase.co/functions/v1/send-telegram';
begin
  v_now  := now() at time zone 'Asia/Tashkent';
  v_bday := business_today();

  for t in
    select id, name, department, due_time, owner_shift_start
      from checklist_templates
     where is_active and due_time is not null
  loop
    foreach f in array array['istikbol','chekhov'] loop
      begin
        continue when checklist_duplicate_shift(t.id, v_bday, t.due_time, t.owner_shift_start, t.department, f);

        v_closing := checklist_is_closing(v_bday, t.due_time, t.owner_shift_start);

        if v_closing then
          -- Закрывает вечерняя смена: те, кто по графику уходит не раньше чем
          -- за час до срока шаблона (кальянная 03:00 → с 02:00, кухня 02:30 →
          -- с 01:30). Срок — самый поздний их конец смены. Вечерней смены
          -- нет — не пишем никому.
          select array_agg(distinct s.employee_id), max(bday_ts(v_bday, safe_time(s.shift_end)))
            into v_ids, v_due
            from schedules s join employees e on e.id = s.employee_id
           where s.date = v_bday and s.filial = f and not coalesce(s.is_day_off, false)
             and e.department = t.department
             and safe_time(s.shift_start) is not null and safe_time(s.shift_end) is not null
             and bday_ts(v_bday, safe_time(s.shift_end)) >= bday_ts(v_bday, t.due_time) - interval '1 hour';
          continue when v_ids is null;
        else
          v_due := checklist_due_effective(v_bday, t.due_time, t.owner_shift_start, t.department, f);
        end if;

        continue when v_now >= v_due + interval '1 hour';

        continue when exists (
          select 1 from checklist_logs l
           where l.template_id = t.id and l.filial = f and l.date = v_bday and l.completed);

        if not v_closing then
          select * from checklist_owners(t.department, t.owner_shift_start, f, v_bday, v_due) into v_own;
          v_ids := v_own.employee_ids;
        end if;
        continue when v_ids is null;

        v_kind := case when v_closing then 'before_due' else 'after_checkin' end;

        continue when exists (
          select 1 from checklist_reminders x
           where x.template_id = t.id and x.filial = f and x.date = v_bday and x.kind = v_kind);

        if v_kind = 'after_checkin' then
          continue when not exists (
            select 1 from attendance att
             where att.date = v_bday and att.filial = f
               and att.employee_id = any(v_ids)
               and att.check_in_time is not null
               and v_now >= bday_ts(v_bday, safe_time(att.check_in_time)) + interval '30 minutes');
        else
          continue when v_due - v_now > interval '1 hour';
        end if;

        v_late := v_closing and v_now >= v_due;
        v_text := '🔔 <b>Не забудь чек-лист</b>' || chr(10)
               || t.name || ' · ' || (case f when 'chekhov' then 'Чехов' else 'Истикбол' end) || chr(10)
               || (case
                     when v_late   then 'Срок был до ' || to_char(v_due,'HH24:MI') || ' — уже прошёл.'
                     when v_closing then 'Срок — до ' || to_char(v_due,'HH24:MI') || '.'
                     else 'Сдай до ' || to_char(v_due + interval '1 hour','HH24:MI')
                          || ' — после этого невыполнение'
                          || (case when t.department = 'Официанты' then ' и штрафной балл.' else '.' end)
                   end)
               || (case when v_closing then chr(10) || 'Сдай его перед уходом.' else '' end);

        v_n := 0;
        for r in
          select distinct p.telegram_id
            from profiles p
           where p.telegram_id is not null and p.employee_id = any(v_ids)
        loop
          perform net.http_post(
            url := v_fn,
            headers := '{"Content-Type":"application/json"}'::jsonb,
            body := jsonb_build_object('chat_id', r.telegram_id, 'text', v_text));
          v_n := v_n + 1;
        end loop;

        insert into checklist_reminders (template_id, filial, date, kind, sent)
        values (t.id, f, v_bday, v_kind, v_n);
        v_sent := v_sent + 1;
      exception when others then
        raise warning 'checklist_remind: шаблон % филиал % — %', t.id, f, sqlerrm;
      end;
    end loop;
  end loop;

  return v_sent;
end $function$;

CREATE OR REPLACE FUNCTION public.checklist_miss_notify_leads()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  r record;
  v_text text;
  v_filial text;
begin
  if NEW.department is null then return NEW; end if;

  -- Всё, что нужно только для письма, — под обработчиком ошибок. Это триггер на
  -- вставке: любое падение здесь откатывает саму запись о невыполнении, а учёт
  -- важнее письма.
  begin
    select f.name into v_filial from filials f where f.id = NEW.filial;

    v_text := '❌ Чек-лист не сдан вовремя' || chr(10) || chr(10)
           || coalesce(NEW.template_name, '') || chr(10)
           || 'Цех: ' || NEW.department || chr(10)
           || 'Филиал: ' || coalesce(v_filial, NEW.filial) || chr(10)
           || 'Сдать надо было до ' || to_char(NEW.due_time + interval '1 hour', 'HH24:MI')
           -- employee_names — строка с именами через запятую, а не массив
           || (case when coalesce(NEW.employee_names, '') <> ''
                    then chr(10) || 'Ответственные: ' || NEW.employee_names
                    else chr(10) || 'Никто из смены не отметил приход' end);

    -- Тем, кто сам был ответственным, письмо уже ушло из checklist_check_overdue —
    -- второй раз не шлём.
    for r in
      select l.telegram_id
        from public.dept_leads_with_telegram(NEW.department) l
       where not (l.employee_id = any(coalesce(NEW.employee_ids, array[]::bigint[])))
    loop
      perform net.http_post(
        url := 'https://omeomdkurvtvirhfkffu.supabase.co/functions/v1/send-telegram',
        headers := '{"Content-Type":"application/json"}'::jsonb,
        body := jsonb_build_object('chat_id', r.telegram_id, 'text', v_text));
    end loop;
  exception when others then
    raise warning 'checklist_miss_notify_leads: % (%)', sqlerrm, sqlstate;
  end;

  return NEW;
end $function$;
