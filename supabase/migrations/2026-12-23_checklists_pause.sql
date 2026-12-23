-- Чек-листы временно закрыты (23.12.2026, решение владельца): экран показывает
-- «идут работы» (CHECKLISTS_PAUSED в js/core.js). Пока сдать лист нельзя,
-- напоминать о нём и записывать просрочку нельзя тоже.
-- checklist-forgive оставлен: он только снимает записи.
--
-- Вернуть: те же две строки с active := true.
select cron.alter_job(job_id := jobid, active := false)
  from cron.job where jobname in ('checklist-remind', 'checklist-overdue');
