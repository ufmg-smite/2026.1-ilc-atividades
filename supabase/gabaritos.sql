-- ============================================================
--  Preparation page, phase 3 — "Gabaritos e relatórios".
--  Run once in Supabase -> SQL Editor -> New query -> Run, BEFORE redeploying the
--  `preparo`, `correction` and `relatorios` Edge Functions. Safe to re-run.
--
--  RLS on, NO policies: only the service-role Edge Functions read or write.
--  Nothing is granted to anon/authenticated.
-- ============================================================

-- The semester's skills ("competências"), each with ONE list of exercises, from the
-- simplest to the hardest: [["02", [1, 2, 4]], ["@ilc-atividade14", [3]], ...]
-- ("02" = homework list 02, "DN" = natural-deduction list, "@<run>" = an activity's questions).
-- A report keeps a COPY of the skills it uses (report_questions.feedback), so editing
-- the catalog never changes a report already published until its question is saved again.
create table if not exists skills (
  semester    text not null,
  id          text not null,                       -- short stable id ("contraex", "hipforte")
  nome        text not null,
  ex          jsonb not null default '[]'::jsonb,
  position    int  not null default 0,
  archived    boolean not null default false,      -- hidden from the menus, never deleted
  updated_at  timestamptz not null default now(),
  updated_by  text,
  primary key (semester, id)
);
alter table skills enable row level security;
grant select, insert, update, delete on skills to service_role;

-- Already present in the database (added when the skills tables were first loaded);
-- repeated here so a fresh project gets it too.
alter table report_questions add column if not exists feedback jsonb;
alter table report_questions add column if not exists updated_by text;
