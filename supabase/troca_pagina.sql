-- ============================================================
--  Page replacement in correcao.html ("Substituir página").
--  Run once in Supabase -> SQL Editor -> New query -> Run, BEFORE redeploying the
--  `correction` Edge Function. Safe to re-run.
--
--  Every replacement writes the new image to a NEW storage path and keeps the old
--  one, so a wrong replacement can be undone ("Restaurar anterior" is itself a new
--  row). Grades are never touched.
--
--  RLS on, NO policies: only the service-role Edge Function reads or writes.
--  Nothing is granted to anon/authenticated.
-- ============================================================

create table if not exists page_versions (
  id        bigserial primary key,
  item_id   bigint not null references correction_items (id) on delete cascade,
  idx       int    not null,                 -- position in correction_items.image_paths
  old_path  text   not null,
  new_path  text   not null,
  by_email  text   not null,
  inliers   int,                             -- alignment check (null for a restore)
  corr      real,
  restore   boolean not null default false,  -- true = went back to an earlier image
  at        timestamptz not null default now()
);
create index if not exists page_versions_item_idx on page_versions (item_id, idx, at);
alter table page_versions enable row level security;
grant select, insert, update, delete on page_versions to service_role;
grant usage, select on sequence page_versions_id_seq to service_role;
