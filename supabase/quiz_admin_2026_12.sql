-- ============================================================
--  Activity administration fixes (December 2026).
--  Run once in Supabase -> SQL Editor -> New query -> Run,
--  BEFORE redeploying the `submit` Edge Function.
--
--  1. rename_quiz(old, new): renames an activity and EVERYTHING that points to
--     it (answers, photos, "entrega em aula" choices and reopenings, edit
--     history) in ONE transaction. Before, only the answers moved: photos and
--     choices were left under the old id, and a failure half-way left answers
--     pointing to an id that did not exist.
--  2. quiz_history also keeps the timing settings and who replaced the version.
--  3. quizzes.ends_at_fixed: optional fixed end (date/time) instead of a duration.
-- ============================================================

-- 1. Atomic rename (a plpgsql function body runs as one transaction).
create or replace function rename_quiz(old_id text, new_id text)
returns void
language plpgsql
set search_path = public
as $$
begin
  if not exists (select 1 from quizzes where id = old_id) then
    raise exception 'quiz % not found', old_id;
  end if;
  if exists (select 1 from quizzes where id = new_id) then
    raise exception 'quiz % already exists', new_id;
  end if;
  update quizzes        set id      = new_id where id      = old_id;
  update submissions    set quiz_id = new_id where quiz_id = old_id;
  update answer_images  set quiz_id = new_id where quiz_id = old_id;
  update lock_choices   set quiz_id = new_id where quiz_id = old_id;
  update lock_overrides set quiz_id = new_id where quiz_id = old_id;
  update quiz_history   set quiz_id = new_id where quiz_id = old_id;
end;
$$;

-- Only the server (service_role, used by the Edge Function) may call it — never
-- the public anon key of the pages.
revoke execute on function rename_quiz(text, text) from public, anon, authenticated;
grant  execute on function rename_quiz(text, text) to service_role;

-- 2. Fuller edit history.
alter table quiz_history add column if not exists duration_minutes  integer;
alter table quiz_history add column if not exists in_class_minutes  integer;
alter table quiz_history add column if not exists show_proof_tools  boolean;
alter table quiz_history add column if not exists ends_at_fixed     timestamptz;
alter table quiz_history add column if not exists replaced_by       text;   -- staff e-mail who saved the NEXT version

-- 3. Optional fixed end date/time (null = use the duration in minutes).
alter table quizzes add column if not exists ends_at_fixed timestamptz;
