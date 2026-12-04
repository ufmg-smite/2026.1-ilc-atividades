-- ============================================================
--  Preparation page, phase 1 — exams: model, scans, booklets, identities, release.
--  Run once in Supabase -> SQL Editor -> New query -> Run, BEFORE redeploying the
--  `preparo` and `correction` Edge Functions. Safe to re-run.
--
--  RLS on, NO policies: only the service-role Edge Functions read or write.
--  Nothing is granted to anon/authenticated.
-- ============================================================

-- A run prepared in preparo.html stays hidden from monitors until a teacher clicks
-- "Disponibilizar na correção". Existing runs keep the default (visible).
alter table correction_runs add column if not exists available boolean not null default true;

-- One row per exam prepared in preparo.html.
create table if not exists exam_layouts (
  run_id      text primary key references correction_runs(id),
  semester    text not null default '',
  model_path  text,                                -- storage: correcao/<run>/modelo.pdf
  n_pages     int  not null,                       -- pages per booklet = pages of the clean PDF
  page_map    jsonb not null default '[]'::jsonb,  -- ["q1", "q1", "q2", null, …] per model page (null = não corrigir)
  regions     jsonb,                               -- {"matricula": {x,y,w,h}, "nome": {…}} fractions of page 1
  boxes       int  not null default 0,             -- digit boxes found on the model (0 = no automatic reading)
  eligible    jsonb,                               -- null = whole class; else ["matricula", …]
  shadow      boolean not null default true,       -- every identity must be confirmed by a person
  overrides   jsonb not null default '{}'::jsonb,  -- manual page placements {scanKey: {as, booklet, pos, question}}
  grouping    jsonb,                               -- last automatic grouping {booklets, loose, blank, at}
  released_at timestamptz,
  released_by text,
  updated_at  timestamptz not null default now(),
  updated_by  text
);
alter table exam_layouts enable row level security;
grant select, insert, update, delete on exam_layouts to service_role;

-- Every scanned page: where it came from, how it matched the model, where its image is.
create table if not exists scan_pages (
  run_id      text not null,
  key         text not null,                       -- "<sha-256 of the PDF file, 16 hex>-<page>"
  file_name   text not null,
  page_no     int  not null,
  seq         int  not null,                       -- scanning order within the run
  scores      jsonb,                               -- ORB inliers per model page [[upright…], [upside down…]]
  ink         real,
  rotated     boolean not null default false,      -- the stored image was turned 180°
  image_path  text,                                -- correcao/<run>/scans/<key>.webp
  head_path   text,                                -- correcao/<run>/heads/<key>.webp (covers only)
  digits      jsonb,                               -- [{p: [10 probabilities] | null}] (covers with boxes)
  created_at  timestamptz not null default now(),
  primary key (run_id, key)
);
create index if not exists scan_pages_seq_idx on scan_pages (run_id, seq);
alter table scan_pages enable row level security;
grant select, insert, update, delete on scan_pages to service_role;

-- Who each booklet belongs to. booklet_id = scan key of the booklet's first page, so
-- decisions survive a regrouping after more scans are added.
create table if not exists exam_identity (
  run_id      text not null,
  booklet_id  text not null,
  matricula   text,                                -- null = not identified yet
  status      text not null default 'pending' check (status in ('auto', 'pending', 'confirmed')),
  proposal    jsonb,                               -- {matricula, reasons, top: [{matricula, ll}], reading}
  decided_by  text,
  decided_at  timestamptz,
  primary key (run_id, booklet_id)
);
alter table exam_identity enable row level security;
grant select, insert, update, delete on exam_identity to service_role;

-- Every identity change made by a person (append-only).
create table if not exists exam_identity_log (
  id          bigserial primary key,
  run_id      text not null,
  booklet_id  text not null,
  old_matricula text,
  new_matricula text,
  by_email    text not null,
  at          timestamptz not null default now()
);
alter table exam_identity_log enable row level security;
grant select, insert, update, delete on exam_identity_log to service_role;
grant usage, select on sequence exam_identity_log_id_seq to service_role;
