-- Защита от повторно отправленных фото (владелец, 15.12.2026: «сделай так,
-- чтобы нельзя было повторно скинуть старое фото»). Подробности и замеры —
-- в js/photo-dup.js.
--
-- Отпечаток — 256 бит; «похожесть» — число несовпавших бит. Перебор всех
-- отпечатков за 90 дней: это несколько тысяч строк, индекс не нужен.
-- Отпечатки живут дольше самих фото (14 дней) намеренно: старый кадр из
-- галереи узнаётся и после того, как файл с сервера убран.

create table if not exists public.media_fingerprints (
  id         bigserial primary key,
  hash       bit(256) not null,
  url        text,
  kind       text,            -- checklist / zone
  filial     text,
  user_id    uuid default auth.uid(),
  user_name  text,
  created_at timestamptz not null default now()
);
create index if not exists media_fingerprints_created_idx on public.media_fingerprints (created_at);

-- Напрямую таблицу никто не читает и не пишет: только через функции ниже.
alter table public.media_fingerprints enable row level security;

-- Есть ли среди отпечатков за 90 дней похожие на присланные. По одной
-- строке на каждый присланный отпечаток, у которого нашёлся двойник
-- (idx — его номер в p_hashes, с единицы), самый близкий.
create or replace function public.media_fingerprint_matches(p_hashes text[], p_max integer default 12)
returns table(idx integer, dist integer, sent_at timestamptz, user_name text, kind text)
language sql
stable
security definer
set search_path = public
as $$
  select q.idx::int, m.dist, m.created_at, m.user_name, m.kind
    from unnest(p_hashes) with ordinality as q(h, idx)
    cross join lateral (
      select bit_count(f.hash # ('x' || q.h)::bit(256))::int as dist, f.created_at, f.user_name, f.kind
        from media_fingerprints f
       where f.created_at > now() - interval '90 days'
       order by 1
       limit 1
    ) m
   where m.dist <= least(greatest(p_max, 0), 40)
   order by q.idx;
$$;

-- Записать отпечатки отправленных фото. Кто прислал — из токена, не из
-- запроса.
create or replace function public.media_fingerprint_add(p_rows jsonb)
returns integer
language sql
security definer
set search_path = public
as $$
  with ins as (
    insert into media_fingerprints (hash, url, kind, filial, user_id, user_name)
    select ('x' || (r->>'hash'))::bit(256), r->>'url', r->>'kind', r->>'filial', auth.uid(), r->>'user_name'
      from jsonb_array_elements(p_rows) r
     where (r->>'hash') ~ '^[0-9a-f]{64}$'
     limit 50
    returning 1
  )
  select count(*)::int from ins;
$$;

revoke all on function public.media_fingerprint_matches(text[], integer) from public, anon;
revoke all on function public.media_fingerprint_add(jsonb) from public, anon;
grant execute on function public.media_fingerprint_matches(text[], integer) to authenticated, service_role;
grant execute on function public.media_fingerprint_add(jsonb) to authenticated, service_role;
