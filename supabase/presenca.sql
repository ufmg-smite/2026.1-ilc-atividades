-- ============================================================
--  Preparation page, phase 4 — "Presença" (scanned attendance lists).
--  Run once in Supabase -> SQL Editor -> New query -> Run, BEFORE redeploying the
--  `preparo` Edge Function. Safe to re-run.
--
--  The sheets are read in the teacher's browser (presenca-worker.js); only numbers are
--  stored here, plus the straightened page image in the private bucket
--  (answers/presenca/<semester>/<key>.webp), which only teachers can open. Delete those
--  images (Storage -> answers -> presenca) at the end of the semester.
--
--  RLS on, NO policies: only the service-role Edge Function reads or writes.
--  Nothing is granted to anon/authenticated.
-- ============================================================

-- One scanned page (sheet) of an official list.
create table if not exists attendance_sheets (
  semester    text not null,
  key         text not null,                       -- "<sha-256 of the PDF file, 16 hex>-<page>"
  file_name   text not null,
  page_no     int  not null,
  batch       text not null,                       -- one upload (several files)
  seq         int  not null,                       -- order within the upload
  blank       boolean not null default false,      -- blank back / unreadable page
  grp         text,                                -- class day it belongs to (attendance_days.grp)
  turma       text,
  geom        jsonb,                               -- {flip, angle, X0, W, sx, ex, top, med, iw, ih}
  rows        jsonb not null default '[]'::jsonb,  -- per printed row: position, ink, matrícula (or candidates)
  date_read   text,                                -- handwritten date as read by the local AI ("DD/MM" | "NENHUMA")
  image_path  text,
  created_at  timestamptz not null default now(),
  created_by  text,
  primary key (semester, key)
);
create index if not exists attendance_sheets_grp_idx on attendance_sheets (semester, grp);
alter table attendance_sheets enable row level security;
grant select, insert, update, delete on attendance_sheets to service_role;

-- A class day: a group of sheets (one copy of each list page). Its date is either decided by
-- the page (handwritten date read on the sheets, consistent with the activities sent in class)
-- or, when anything is ambiguous, chosen by a teacher (status 'confirmado').
create table if not exists attendance_days (
  semester    text not null,
  grp         text not null,
  date        date,
  status      text not null default 'pendente' check (status in ('pendente', 'confirmado')),
  exam_run    text,                                -- an exam taken that day (its takers are never "F")
  decided_by  text,
  decided_at  timestamptz,
  primary key (semester, grp)
);
alter table attendance_days enable row level security;
grant select, insert, update, delete on attendance_days to service_role;

-- A teacher's decision on one student x day (review queue). decision null = undone.
create table if not exists attendance_decisions (
  semester    text not null,
  matricula   text not null,
  date        date not null,
  decision    text check (decision in ('P', 'F', '-', '?')),
  by_email    text not null,
  at          timestamptz not null default now(),
  primary key (semester, matricula, date)
);
alter table attendance_decisions enable row level security;
grant select, insert, update, delete on attendance_decisions to service_role;
