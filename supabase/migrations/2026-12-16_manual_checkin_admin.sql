-- Ручная отметка прихода: не только владелец (boss), но и управляющие (admin).
-- 16.12.2026: отметку просил «для себя» Самойлов — у него роль admin, а функция
-- пускала только boss, и кнопки он не видел.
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
  if v_me.role is null or v_me.role not in ('boss', 'admin') then
    raise exception 'Отмечать вручную может только владелец или управляющий';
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
          v_emp.name, p_filial, coalesce(v_me.name, 'руководство'))
  returning * into v_rec;
  perform set_config('slon.manual_time', '', true);
  return v_rec;
end $function$;
