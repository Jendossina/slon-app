-- Ссылку на ролик прихода ставит сама база, а не телефон (20.12.2026).
--
-- Порядок на телефоне: отметка → загрузка ролика → запись ссылки в отметку.
-- Если человек закрывает приложение или гасит экран через пару секунд после
-- съёмки, iPhone останавливает страницу ровно между «файл долетел» и «ссылка
-- записана»: ролик лежит в хранилище, а в ведомости отметка без видео, и в
-- журнал отказов это тоже не попадает. Так было 20.12 (отметка 2267): файл
-- загружен в 13:05:07, дальше с телефона ни одного запроса.
--
-- Теперь, как только в task-reports появляется файл checkin-<сотрудник>-….mp4,
-- триггер вписывает его в последнюю отметку этого сотрудника без видео.
-- Защита от подстановки: файл должен быть загружен тем же аккаунтом, что и
-- отметка (storage.objects.owner = attendance.user_id). Окно — трое суток,
-- столько же телефон держит ролик для досылки. Уже заполненное видео не
-- трогаем. Ошибка триггера загрузку не ломает.
--
-- Клиентский код остаётся как был: его запись ссылки теперь просто повтор,
-- attendance_guard не даёт сотруднику перезаписать уже стоящее видео.

create or replace function public.checkin_video_autolink()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_emp bigint;
  v_id  bigint;
begin
  if NEW.bucket_id <> 'task-reports' or NEW.owner is null then
    return NEW;
  end if;
  v_emp := nullif(substring(NEW.name from '^checkin-([0-9]+)-[0-9]+\.[A-Za-z0-9]+$'), '')::bigint;
  if v_emp is null then
    return NEW;
  end if;

  begin
    select a.id into v_id
      from attendance a
     where a.employee_id = v_emp
       and a.user_id = NEW.owner
       and a.checkin_video is null
       and a.created_at > coalesce(NEW.created_at, now()) - interval '3 days'
       and a.created_at <= coalesce(NEW.created_at, now()) + interval '1 minute'
     order by a.created_at desc
     limit 1;

    if v_id is not null then
      update attendance
         set checkin_video = 'https://omeomdkurvtvirhfkffu.supabase.co/storage/v1/object/public/task-reports/' || NEW.name
       where id = v_id and checkin_video is null;
    end if;
  exception when others then
    raise warning 'checkin_video_autolink: %', sqlerrm;
  end;
  return NEW;
end $function$;

drop trigger if exists checkin_video_autolink on storage.objects;
create trigger checkin_video_autolink
  after insert on storage.objects
  for each row execute function public.checkin_video_autolink();
