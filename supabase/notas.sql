-- ============================================================
--  Phase 5 of preparo.html: "Notas e arquivo".
--  Run once in the SQL editor BEFORE redeploying the `preparo` function.
--  Everything here is read/written only by the function (service_role).
-- ============================================================

-- The semester's grade rules, as the teacher set them in the form: which correction is
-- P1/P2/P3/substitutiva/exame especial, the weights, which activities count, the
-- per-student bonus. One JSON per semester; the grades themselves are always recomputed.
create table if not exists final_grade_config (
  semester    text primary key,
  config      jsonb not null default '{}'::jsonb,
  updated_by  text,
  updated_at  timestamptz not null default now()
);
alter table final_grade_config enable row level security;
grant select, insert, update on final_grade_config to service_role;

-- Space used in Storage, per bucket and folder (answers/<quiz>/…, answers/correcao/<run>/…,
-- answers/presenca/<semester>/…). Sizes come from the objects' metadata.
create or replace function public.storage_usage()
returns table (bucket text, folder text, sub text, files bigint, bytes bigint)
language sql stable security definer set search_path = '' as $$
  select o.bucket_id,
         split_part(o.name, '/', 1),
         case when split_part(o.name, '/', 1) in ('correcao', 'presenca', 'relatorios')
              then split_part(o.name, '/', 2) else '' end,
         count(*),
         coalesce(sum((o.metadata ->> 'size')::bigint), 0)
  from storage.objects o
  group by 1, 2, 3
$$;

-- Size of the database itself (the free plan allows 500 MB).
create or replace function public.database_size()
returns bigint
language sql stable security definer set search_path = '' as $$
  select pg_database_size(current_database())
$$;

revoke all on function public.storage_usage() from public, anon, authenticated;
revoke all on function public.database_size() from public, anon, authenticated;
grant execute on function public.storage_usage() to service_role;
grant execute on function public.database_size() to service_role;
