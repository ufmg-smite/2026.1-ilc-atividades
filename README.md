# ILC — Atividades práticas

A lightweight web platform for short, timed **in-class activities** for the ILC course:
students answer open questions (with math-notation support and a live preview), and their
answers are collected for discussion and quick analysis afterwards.

## For students

Open the activity page, enter your **name + e-mail**, then
answer each question and click **Enviar**. You can revise and resend until the time runs out —
the last version counts.

> **Activity page:**  https://ufmg-smite.github.io/2026.1-ilc-atividades/

## How it works

- **Front-end (this repo):** two static pages served by GitHub Pages — `index.html` (students)
  and `admin.html` (teacher panel). No build step.
- **Back-end:** [Supabase](https://supabase.com) — a Postgres database plus a single Edge
  Function that stores answers and enforces the time window (using server time).
- **Questions live in the database**, created and edited from the admin panel — **not in this
  repo**, so they aren't visible before class.
- **Staff sign in with Google only** (an allowlist of e-mails in the `staff` table). Students
  need no account and no code: the open activity and its time window are the only gate.
- **No answer is sent to an external AI service** — the answers stay in the backend.

## Repository contents

| Path | What it is |
|---|---|
| `index.html` | The student activity page |
| `admin.html` | Teacher control panel — open/close activities, author questions, download answers |
| `supabase/` | Database schema and the Edge Function (`functions/submit`) |
| `export.py` | Download an activity's answers to a CSV (run locally, standard-library Python) |
| `correcao.html` | Grading page — review one question across all students, keyboard-driven; "Substituir página" replaces an illegible page with a photo or file, aligned onto the stored page in the browser (`exam-worker.js` "align") and accepted only if it is the same sheet; exams: teachers only, activities: teachers and monitors |
| `supabase/correction.sql` | Schema for the correction app (`correction_*` tables) |
| `supabase/troca_pagina.sql` | `page_versions`: every page replacement (old and new storage path, who, when, alignment check); old images are kept and restorable |
| `supabase/functions/correction/` | Edge Function serving the grading queue and the audit log |
| `preparo.html` | Semester preparation (teachers only): class roster from the official PDFs (read in the browser with `lib/pdfjs`); exams tab (`preparo-provas.js`) |
| `exam-engine.js`, `exam-worker.js` | Scanned exams, in the browser: page identification against the clean PDF (OpenCV ORB + homography, `lib/opencv`), booklet grouping (sequence decoding), matrícula boxes read with `lib/digits` and matched to the roster (one-to-one assignment); enhanced WebP pages |
| `lib/digits/`, `pipeline/train_digits.py` | Tiny handwritten-digit classifier (MLP, int8 weights, trained on MNIST only) and its training script |
| `roster-pdf.js` | Parser of the official "Lista para Assinaturas" PDFs (pdf.js text layer) |
| `preparo-gabaritos.js`, `supabase/gabaritos.sql` | "Gabaritos e relatórios" tab of `preparo.html`: per question statement, gabarito (Markdown + LaTeX, live preview in the report layout), the barème (the only editor — `correcao.html` links here) with a competência per criterion, bonus, "para ir além"; the semester's skills catalog (`skills`); "Baixar gabarito" print layout. A report is published only once every question has its skills table |
| `preparo-presenca.js`, `presenca-logic.js`, `presenca-worker.js`, `supabase/presenca.sql` | "Presença" tab of `preparo.html`: scanned attendance lists (batches of several days, any order) read in the browser — printed matrículas matched digit by digit to the roster, ink in each signature box (OpenCV.js); class days from the handwritten dates (local AI) with a confirmation queue for anything ambiguous; review of "?" and absences of students near the 25% limit; presence per class and CSV. Page images in the private bucket (`answers/presenca/…`, delete at the end of the semester) |
| `supabase/preparo.sql`, `supabase/provas.sql`, `supabase/functions/preparo/` | `roster` and exam tables (`exam_layouts`, `scan_pages`, `exam_identity`) and their teacher-only Edge Function |
| `pipeline/` | Local pipeline: preprocess, transcribe and pre-grade the scans offline |

## Notes

- **No secrets** are stored in this repo — the database service key lives only as a Supabase
  secret (the public anon key in the pages is public by design and cannot reach any table). **No questions or student answers** are stored here either.
- Deployment/configuration details are kept separately from this public repo.

## Correcting handwritten work

`correcao.html` is a second, separate staff page for grading scanned answers. It
shares only the `staff` allowlist and the private Storage bucket with the quiz
platform — everything else lives in its own `correction_*` tables and its own
Edge Function, so it can be lifted into a project of its own later.

How the work is split:

- **On the teacher's machine** (`pipeline/`, see its README): scans are cleaned
  up, transcribed and pre-graded by local models. No image is sent anywhere.
- **In the browser**: each answer is reviewed next to its scan, with a proposed
  score and a justification already written. One key accepts it.
- **Interactively**: a transcription can be fixed in place, and re-weighting the
  barème reprices every pending answer instantly. Nothing is sent to an external
  AI service from the browser or the backend.

Two design points worth knowing before reading the code:

- **The grading model never outputs a score.** It reports which barème criteria
  an answer satisfies; the points live in `correction_criteria`. Re-weighting the
  barème is therefore arithmetic, not inference — instant, free, and applied to
  every answer still pending.
- **A human decision is final.** Once someone commits a score it is stored as a
  number and never recomputed, so later barème edits can never quietly rewrite a
  grade that was already reviewed. `correction_events` is append-only and records
  who decided what, which is what answers "why did I get this grade?" — and who
  the student should be sent to.

Setup: run `supabase/correction.sql` once, deploy the `correction` function, and
add the graders to `staff` (`auth_staff.sql`).
