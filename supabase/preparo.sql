-- ============================================================
--  Preparation page (preparo.html) — phase 0: class roster + course calendar.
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

-- The course calendar: first/last day, weekdays of each turma, and exceptions
-- (holidays / extra classes). Class days are computed from it by the page.
create table if not exists course_calendar (
  semester    text primary key,
  start_date  date,
  end_date    date,
  schedule    jsonb not null default '{}'::jsonb,   -- {"TA1": [1, 3], "TN": [2, 4]}  (0 = domingo)
  exceptions  jsonb not null default '[]'::jsonb,   -- [{"date": "2026-10-12", "turma": null | "TA1",
                                                    --   "kind": "sem_aula" | "extra", "note": "feriado"}]
  updated_at  timestamptz not null default now(),
  updated_by  text
);
alter table course_calendar enable row level security;
grant select, insert, update, delete on course_calendar to service_role;
