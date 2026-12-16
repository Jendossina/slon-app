-- Ручная отметка прихода владельцем (16.12.2026).
--
-- С v170 приход без видео не записывается. Если у человека не работает камера
-- (сломана, запрещена, телефон сел), отметиться сам он не сможет — отмечает
-- владелец, со своего телефона, указав время прихода.
--
-- Почему функция, а не обычная вставка: триггер attendance_guard ставит время
-- по часам сервера («сейчас»), а владелец может отмечать задним числом — человек
-- пришёл в 11:55, а отметили в 12:20. Функция передаёт время триггеру через
-- локальную настройку slon.manual_time; напрямую клиент её выставить не может
-- (set_config через PostgREST не вызывается), только через эту функцию, а она
-- пускает одного владельца (role = 'boss').
--
-- Опоздание и штраф считаются тем же триггером от указанного времени.
-- Кто отметил — в manual_by; в ведомости такая отметка подписана «вручную».

alter table public.attendance add column if not exists manual_by text;

create or replace function public.attendance_guard()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_local  timestamp := (now() at time zone 'Asia/Tashkent');
  v_time   text      := to_char((now() at time zone 'Asia/Tashkent'), 'HH24:MI');
  v_manual text      := nullif(current_setting('slon.manual_time', true), '');
  v_min    int;
  v_date   date;
  v_start  text;
  v_late   int := 0;
  v_pen    int := 0;
  v_excused boolean := false;
  v_privileged boolean;
begin
  v_min := extract(hour from v_local)::int * 60 + extract(minute from v_local)::int;

  if TG_OP = 'INSERT' then
    v_date := public.business_today();   -- смена до 8 утра относится ко вчерашнему дню
    NEW.date := v_date;
    -- Ручная отметка владельца: время берём из функции attendance_manual_checkin
    if v_manual is not null then
      v_time := v_manual;
      v_min  := split_part(v_manual, ':', 1)::int * 60 + split_part(v_manual, ':', 2)::int;
    else
      NEW.manual_by := null;             -- сотрудник «ручной» отметку себе не поставит
    end if;
    NEW.check_in_time := v_time;

    select s.shift_start into v_start
      from schedules s
     where s.employee_id = NEW.employee_id
       and s.date = v_date
       and coalesce(s.is_day_off, false) = false
       and s.shift_start is not null
     limit 1;

    if v_start is not null then
      v_late := greatest(0, v_min - (split_part(v_start, ':', 1)::int * 60 + split_part(v_start, ':', 2)::int));
      -- Штрафы с 12.11.2026: 6–15 мин 50 000, 16–30 — 75 000, 31–60 — 100 000, больше часа — 150 000
      v_pen := case when v_late <= 5  then 0
                    when v_late <= 15 then 50000
                    when v_late <= 30 then 75000
                    when v_late <= 60 then 100000
                    else 150000 end;
    end if;

    if v_pen > 0 and exists (
         select 1 from shift_requests r
          where r.kind = 'late' and r.status = 'approved'
            and r.employee_id = NEW.employee_id and r.date = v_date) then
      v_pen := 0;
      v_excused := true;
    end if;

    NEW.late_minutes := v_late;
    NEW.penalty      := v_pen;
    NEW.is_late      := v_late > 5;
    NEW.late_excused := v_excused;
    return NEW;
  end if;

  -- UPDATE
  if coalesce(current_setting('slon.excuse_late', true), '') = '1' then
    return NEW;
  end if;

  select exists (select 1 from profiles p
                  where p.user_id = auth.uid() and p.role = any(array['admin','manager']))
    into v_privileged;
  if v_privileged then
    return NEW;                          -- руководство правит запись как раньше
  end if;

  NEW.employee_id   := OLD.employee_id;
  NEW.date          := OLD.date;
  NEW.check_in_time := OLD.check_in_time;
  NEW.is_late       := OLD.is_late;
  NEW.late_minutes  := OLD.late_minutes;
  NEW.penalty       := OLD.penalty;
  NEW.late_excused  := OLD.late_excused;
  NEW.manual_by     := OLD.manual_by;

  -- Видео можно только ДОСЛАТЬ: пока его нет — принимаем, дальше не трогаем.
  if OLD.checkin_video is not null then
    NEW.checkin_video := OLD.checkin_video;
  end if;

  -- Единственное, что сотрудник вправе изменить помимо этого — закрыть смену
  if OLD.check_out_time is null and NEW.check_out_time is not null then
    NEW.check_out_time := v_time;
  else
    NEW.check_out_time := OLD.check_out_time;
  end if;
  return NEW;
end $function$;

-- Отметить приход за сотрудника. p_time — «ЧЧ:ММ» по Ташкенту.
create or replace function public.attendance_manual_checkin(p_employee_id bigint, p_time text, p_filial text)
 returns public.attendance
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_me  profiles;
  v_emp employees;
  v_rec attendance;
begin
  select * into v_me from profiles where user_id = auth.uid();
  if v_me.role is distinct from 'boss' then
    raise exception 'Отмечать вручную может только владелец';
  end if;
  if p_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    raise exception 'Время в виде ЧЧ:ММ';
  end if;
  select * into v_emp from employees where id = p_employee_id;
  if v_emp.id is null then raise exception 'Нет такого сотрудника'; end if;

  perform set_config('slon.manual_time', p_time, true);
  insert into attendance (employee_id, user_id, user_name, filial, manual_by)
  values (p_employee_id,
          (select user_id from profiles where employee_id = p_employee_id limit 1),
          v_emp.name, p_filial, coalesce(v_me.name, 'владелец'))
  returning * into v_rec;
  perform set_config('slon.manual_time', '', true);
  return v_rec;
end $function$;

revoke all on function public.attendance_manual_checkin(bigint, text, text) from public, anon;
grant execute on function public.attendance_manual_checkin(bigint, text, text) to authenticated;
