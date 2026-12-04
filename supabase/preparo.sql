-- ============================================================
--  Preparation page (preparo.html) — phase 0: class roster.
--  Run once in Supabase -> SQL Editor -> New query -> Run,
--  BEFORE deploying the `preparo` Edge Function. Safe to re-run.
--
--  RLS on, NO policies: only the service-role Edge Function reads or writes,
--  and it allows teachers only. Nothing is granted to anon/authenticated.
-- ============================================================

-- One row per student per semester, from the official UFMG lists ("Lista para
-- Assinaturas" PDFs). Importing never deletes: a student missing from a newer
-- list keeps their row (the page flags it).
create table if not exists roster (
  semester    text not null,                    -- "2026/2", as printed on the lists
  matricula   text not null,                    -- digits only
  nome        text not null,
  turma       text not null default '',
  email       text,                             -- optional (CSV import or typed)
  status      text not null default 'ativo' check (status in ('ativo', 'cancelado', 'trancado')),
  obs         text not null default '',         -- note printed on the list: "CANC. A PEDIDO", "TRANCAMENTO TOTAL"…
  source      text not null default '',         -- e.g. "ilc-ta1.pdf (emissão 15/09/2026)"
  updated_at  timestamptz not null default now(),
  updated_by  text,
  primary key (semester, matricula)
);
create index if not exists roster_turma_idx on roster (semester, turma);
alter table roster enable row level security;
grant select, insert, update, delete on roster to service_role;

-- (A `course_calendar` table was created by the first version of this file and then
--  dropped from the design: class dates come from the scanned attendance lists. If it
--  exists it is empty and unused; it can be deleted from the dashboard.)
