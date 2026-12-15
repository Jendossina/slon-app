-- Фотоотчёт по зонам с проверкой ИИ (владелец, 15.12.2026: «бармен скидывает
-- отчёт, а ИИ проверяет и сравнивает с референсом, если что-то не так —
-- говорит, что доделать»).
--
-- Как устроено:
--   * У чек-листа есть зоны («Барная стойка», «Холодильник», «Мойка»). У зоны —
--     эталонные фото и пара строк, на что смотреть. Зоны свои у каждого
--     филиала: бар в Чехове и бар на Истикболе выглядят по-разному.
--   * Сотрудник снимает зону, функция check-zone сравнивает снимок с эталоном
--     и пишет итог в checklist_logs.zone_reports: принято / что доделать.
--   * Итог — подсказка и сведения для менеджера. Закрыть чек-лист можно и без
--     него, штрафов за него нет (решение владельца 15.12.2026).
--
-- Эталоны лежат в task-reports под checklist-ref/ — ночная уборка их не
-- трогает. Ежедневные снимки зон (zone-...) живут обычные 14 дней.

create table if not exists public.checklist_zones (
  id          bigserial primary key,
  template_id bigint not null references public.checklist_templates(id) on delete cascade,
  filial      text   not null,
  name        text   not null,
  criteria    text   not null default '',
  ref_media   jsonb  not null default '[]'::jsonb,   -- [{url}] — 1–3 эталонных снимка
  sort        integer not null default 0,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists checklist_zones_tpl_idx on public.checklist_zones (template_id, filial) where is_active;

alter table public.checklist_zones enable row level security;

drop policy if exists checklist_zones_read on public.checklist_zones;
create policy checklist_zones_read on public.checklist_zones for select to authenticated using (true);

-- Заводят и правят эталоны управляющий и менеджеры. Владелец — наблюдатель.
drop policy if exists checklist_zones_write on public.checklist_zones;
create policy checklist_zones_write on public.checklist_zones for all to authenticated
  using (exists (select 1 from profiles p where p.user_id = auth.uid() and p.role = any(array['admin','manager'])))
  with check (exists (select 1 from profiles p where p.user_id = auth.uid() and p.role = any(array['admin','manager'])));

comment on table public.checklist_zones is
  'Зоны фотоотчёта чек-листа: эталонные фото и что проверять. ИИ (check-zone) сравнивает с ними снимок сотрудника.';

-- Итоги проверки: { "<zone_id>": {url, verdict, issues[], comment, by, at, attempts} }
alter table public.checklist_logs add column if not exists zone_reports jsonb;
comment on column public.checklist_logs.zone_reports is
  'Проверка фото по зонам: ключ — id зоны из checklist_zones. Пишет только функция check-zone.';

-- Итог проверки пишет только сервер. Иначе «принято» можно было бы вписать
-- себе прямо из телефона, не показывая ИИ ни одного снимка.
create or replace function public.checklist_zone_reports_guard()
returns trigger
language plpgsql
as $$
begin
  if coalesce(auth.role(), '') in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then
      new.zone_reports := null;
    elsif new.zone_reports is distinct from old.zone_reports then
      new.zone_reports := old.zone_reports;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists checklist_zone_reports_guard on public.checklist_logs;
create trigger checklist_zone_reports_guard
  before insert or update on public.checklist_logs
  for each row execute function public.checklist_zone_reports_guard();

-- Запись итога одной зоны. Склейка в базе: две зоны, проверенные в одну
-- секунду с разных телефонов, не затирают друг друга. Счётчик попыток —
-- менеджеру видно, со скольких заходов зону приняли.
create or replace function public.checklist_zone_report_put(p_log_id bigint, p_zone_id bigint, p_report jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_key text := p_zone_id::text;
  v_prev int;
  v_rep jsonb;
  v_all jsonb;
begin
  select coalesce((zone_reports -> v_key ->> 'attempts')::int, 0) into v_prev
    from checklist_logs where id = p_log_id for update;
  if not found then raise exception 'checklist_log % not found', p_log_id; end if;
  v_rep := p_report || jsonb_build_object('attempts', v_prev + 1);
  update checklist_logs
     set zone_reports = coalesce(zone_reports, '{}'::jsonb) || jsonb_build_object(v_key, v_rep)
   where id = p_log_id
   returning zone_reports into v_all;
  return v_rep;
end;
$$;

revoke all on function public.checklist_zone_report_put(bigint, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.checklist_zone_report_put(bigint, bigint, jsonb) to service_role;

-- Эталоны не удаляются ночной уборкой
create or replace function public.media_expired(p_days integer default 14, p_orphan_days integer default 2)
returns table(name text, bytes bigint, reason text)
language sql
stable security definer
set search_path to 'public', 'storage'
as $function$
  select o.name,
         coalesce((o.metadata->>'size')::bigint, 0) as bytes,
         case when o.created_at < now() - make_interval(days => greatest(p_days, 1))
              then 'expired' else 'orphan' end as reason
    from storage.objects o
   where o.bucket_id = 'task-reports'
     and o.name not like 'dishware/%'      -- каталог посуды живёт всегда
     and o.name not like 'receipt-%'       -- фото кассы тоже: это документ
     and o.name not like 'screen/%'        -- и врезки на телевизорах в зале
     and o.name not like 'kb/%'            -- и видео стандартов
     and o.name not like 'checklist-ref/%' -- и эталоны зон чек-листов
     and (
       o.created_at < now() - make_interval(days => greatest(p_days, 1))
       -- Видео, которое загрузилось, но так и не привязалось к отметке: связь
       -- оборвалась между загрузкой файла и записью ссылки. Такое видео не
       -- увидит никто и никогда, а место занимает. Свежие не трогаем — там
       -- ещё может дописаться отложенная привязка.
       or (o.name like 'checkin-%'
           and o.created_at < now() - make_interval(days => greatest(p_orphan_days, 1))
           and not exists (select 1 from public.attendance a
                            where a.checkin_video like '%' || o.name))
     )
   order by o.created_at;
$function$;
