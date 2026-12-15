-- Обкатка фотоотчёта по зонам: пока его видит только владелец (canSeeZones в
-- js/core.js), и заводит зоны тоже он. Его роль — наблюдатель (boss), а
-- писать в checklist_zones могли только admin/manager, поэтому разрешаем
-- запись ему по id. Управляющий и менеджеры права сохраняют — пригодятся,
-- когда зоны откроют всем.
drop policy if exists checklist_zones_write on public.checklist_zones;
create policy checklist_zones_write on public.checklist_zones for all to authenticated
  using (
    auth.uid() = '8d0f1022-502a-4d46-95bf-743d564ba505'::uuid
    or exists (select 1 from profiles p where p.user_id = auth.uid() and p.role = any(array['admin','manager']))
  )
  with check (
    auth.uid() = '8d0f1022-502a-4d46-95bf-743d564ba505'::uuid
    or exists (select 1 from profiles p where p.user_id = auth.uid() and p.role = any(array['admin','manager']))
  );
