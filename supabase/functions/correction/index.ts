// ============================================================
//  Edge Function: correction backend (single endpoint, routes on `action`)
//
//  Reviewing handwritten answers: the local pipeline transcribes and grades
//  the scans offline, pushes the result here, and this function serves the
//  review queue to correcao.html and records every human decision.
//
//  ALL actions are staff-only (Google session + `staff` allowlist), because
//  every one of them touches student work. Deploy with "Verify JWT" OFF, like
//  the quiz function: the gate is the allowlist check below, not the platform's
//  JWT check (which would also break the CORS preflight).
//    { action:"whoami" }
//    { action:"listRuns" }
//    { action:"saveRun",        runId, title, scaleTotal?, archived? }   [teacher]
//    { action:"importFromQuiz", runId, title, quizId }                   [teacher]
//    { action:"getRubric",      runId }
//    { action:"saveRubric",     runId, questionId, question?, criteria } [teacher]
//    { action:"queue",          runId, questionId, order? }
//    { action:"commit",         itemId, score, justification, criteria, kind }
//    { action:"saveTranscription", itemId, transcription, source? }   source "model" = [teacher]
//    { action:"saveProposal",   itemId, criteria, justification, model }   [teacher] local-AI pre-correction
//    { action:"exportRows",     runId }
//    { action:"reportStatus",   runId }        student report: state, links, progress
//    { action:"publishReport",  runId, published, title?, notaBase?, rounding? }  [teacher] (needs the skills table)
//    { action:"linkStudent",    email, matricula }   quiz e-mail -> matrícula (reports) [teacher]
//    { action:"history",        itemId }             every grade change of one answer (read-only)
//    { action:"gradesTable" }   every enrolled student × every exam/activity, real grades 0–100 [teacher]
//    { action:"replacePage",    itemId, index, dataBase64, inliers, corr }  new image for one page
//    { action:"restorePage",    itemId, index }      back to the image before the last replacement
//        (both: exams = teachers only; activities = teachers and monitors)
//
//  THE ONE RULE THAT SHAPES EVERYTHING: the grading model never emits a score.
//  It reports which barème criteria an answer satisfies; points live in the
//  database. Re-weighting the barème is therefore arithmetic, not inference —
//  instant, free, and applied to every answer still pending. Answers a human
//  has already decided keep their committed score forever.
//
//  SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are injected automatically.
// ============================================================

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SUPA_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const BUCKET = "answers"; // same private bucket the quiz platform uses

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "content-type": "application/json" },
  });
}

function db(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${SUPA_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SERVICE,
      Authorization: `Bearer ${SERVICE}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
}

function storage(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${SUPA_URL}/storage/v1/${path}`, {
    ...init,
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, ...(init.headers || {}) },
  });
}

const enc = encodeURIComponent;
async function rows(path: string): Promise<any[]> {
  const res = await db(path);
  if (!res.ok) return [];
  return (await res.json().catch(() => [])) as any[];
}

// PostgREST caps a response at 1000 rows: page through bigger reads. A failed
// request throws (-> error 500) instead of silently returning a partial list.
async function rowsAll(path: string): Promise<any[]> {
  const out: any[] = [];
  for (let off = 0; ; off += 1000) {
    const res = await db(`${path}&limit=1000&offset=${off}`);
    if (!res.ok) throw new Error(`read failed: ${res.status}`);
    const r = (await res.json()) as any[];
    out.push(...r);
    if (r.length < 1000) return out;
  }
}

// ---------- staff auth (identical model to the quiz function) ----------
async function verifiedEmail(req: Request): Promise<string | null> {
  const m = (req.headers.get("authorization") || "").match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const res = await fetch(`${SUPA_URL}/auth/v1/user`, {
    headers: { apikey: SERVICE, Authorization: `Bearer ${m[1]}` },
  });
  if (!res.ok) return null;
  const u = await res.json().catch(() => null);
  return ((u?.email || "").toLowerCase().trim()) || null;
}

async function authStaff(
  req: Request,
): Promise<{ email: string; role: string } | { denied: true } | null> {
  const email = await verifiedEmail(req);
  if (!email) return null;
  const r = await rows(`staff?email=eq.${enc(email)}&select=role`);
  const role = r[0]?.role ?? null;
  return role ? { email, role } : { denied: true };
}

// Monitors grade (queue, commit, history, export); preparing a correction
// (runs, imports, barème) and publishing/linking reports is for teachers.
const TEACHER_ACTIONS = new Set(["saveRun", "importFromQuiz", "saveRubric", "publishReport", "linkStudent",
                                 "gradesTable", "saveProposal"]);

// "Substituir página": exams (runs prepared from scans, source null) only by teachers;
// activities (imported from a quiz) by teachers and monitors. Decided 05/12.
function mayReplacePages(who: { role: string }, run: any): boolean {
  return !!run && (who.role === "teacher" || (run.source !== null && run.source !== undefined));
}

// <base>.webp | <base>.v3.webp -> <base>.v<n>.webp (a new object; the old one stays)
function versionedPath(old: string, n: number): string {
  const stem = old.replace(/\.[a-z0-9]+$/i, "").replace(/\.v\d+$/, "");
  return `${stem}.v${n}.webp`;
}

// ---------- rate limiting (same DB-backed scheme as the quiz function) ----------
// This endpoint runs with "Verify JWT" off, so it is publicly reachable and does
// its own auth. Only FAILED auth counts toward the lockout: a grader clicking
// through 160 answers must never be throttled.
const ADMIN_MAX_FAILS = 8;
const ADMIN_WINDOW_SEC = 600;

function clientIp(req: Request): string {
  return (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
}

async function rateCount(bucket: string, windowSec: number): Promise<number> {
  const since = new Date(Date.now() - windowSec * 1000).toISOString();
  const res = await db(
    `rate_limit?bucket=eq.${enc(bucket)}&created_at=gte.${enc(since)}&select=id`,
    { headers: { Prefer: "count=exact", Range: "0-0" } },
  );
  return parseInt(res.headers.get("content-range")?.split("/")[1] ?? "0", 10) || 0;
}

async function rateHit(bucket: string): Promise<void> {
  await db(`rate_limit`, {
    method: "POST", headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ bucket }),
  });
  const cutoff = new Date(Date.now() - 3600 * 1000).toISOString();
  await db(`rate_limit?bucket=eq.${enc(bucket)}&created_at=lt.${enc(cutoff)}`,
           { method: "DELETE", headers: { Prefer: "return=minimal" } });
}

// ---------- pricing: verdicts x points -> a score ----------
// The single place a score is ever computed. `verdicts` is what the model (or
// the reviewer) said about each criterion; `defs` is the current barème.
function priceProposal(verdicts: any, defs: any[]): { score: number; max: number; breakdown: any[] } {
  let score = 0, max = 0;
  const breakdown: any[] = [];
  for (const d of defs) {
    const pts = Number(d.points) || 0;
    max += pts;
    const v = verdicts?.[d.key];
    const met = v?.met === true;
    if (met) score += pts;
    breakdown.push({ key: d.key, label: d.label, points: pts, met, note: v?.note || "" });
  }
  return { score: Math.round(score * 100) / 100, max: Math.round(max * 100) / 100, breakdown };
}


Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let p: Record<string, any>;
  try { p = await req.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  const action = p.action;

  // Authenticate FIRST: a valid staff session is never throttled; the per-IP
  // counter only gates failed attempts (else anyone on the same network could
  // lock the graders out with a few bad calls).
  const who = await authStaff(req);
  if (!who) {
    const ip = clientIp(req);
    if (await rateCount(`corr:${ip}`, ADMIN_WINDOW_SEC) >= ADMIN_MAX_FAILS) {
      return json({ error: "Muitas tentativas. Aguarde alguns minutos e tente de novo." }, 429);
    }
    await rateHit(`corr:${ip}`);   // only failed auth counts toward the lockout
    return json({ error: "unauthenticated", message: "Faça login com a sua conta Google." }, 403);
  }
  if ("denied" in who) return json({ error: "sem_acesso", message: "Este e-mail não tem acesso." }, 403);
  if (TEACHER_ACTIONS.has(action) && who.role !== "teacher") {
    return json({ error: "forbidden", message: "Ação restrita a docentes." }, 403);
  }

  if (action === "whoami") return json({ ok: true, email: who.email, role: who.role }, 200);

  // Exams prepared in preparo.html stay hidden from monitors until a teacher releases
  // them ("Disponibilizar na correção"). Runs without the column / flag are visible.
  if (who.role !== "teacher") {
    let rid = p.runId ? String(p.runId) : "";
    if (!rid && p.itemId !== undefined && Number.isFinite(Number(p.itemId))) {
      rid = (await rows(`correction_items?id=eq.${Number(p.itemId)}&select=run_id`))[0]?.run_id || "";
    }
    if (rid) {
      const r = (await rows(`correction_runs?id=eq.${enc(rid)}&select=*`))[0];
      if (r && r.available === false) {
        return json({ error: "nao_disponivel", message: "Esta correção ainda não foi disponibilizada." }, 403);
      }
    }
  }

  // ---------------- runs ----------------
  if (action === "listRuns") {
    const rs = (await rows(
      `correction_runs?select=*&order=created_at.desc` +
      (p.includeArchived === true ? "" : "&archived=eq.false"),
    )).filter((r: any) => who.role === "teacher" || r.available !== false)
      .map((r: any) => ({ id: r.id, title: r.title, source: r.source, scale_total: r.scale_total,
                          archived: r.archived, created_at: r.created_at, available: r.available !== false }));
    return json({ ok: true, runs: rs }, 200);
  }

  if (action === "saveRun") {
    const runId = String(p.runId || "");
    if (!/^[a-z0-9-]{1,60}$/.test(runId)) {
      return json({ error: "ID inválido (letras minúsculas, números e hífens)" }, 400);
    }
    if (!p.title) return json({ error: "Título obrigatório" }, 400);
    const body: any = { id: runId, title: p.title, created_by: who.email };
    if (p.scaleTotal !== undefined) body.scale_total = p.scaleTotal;
    if (p.archived !== undefined) body.archived = p.archived === true;
    const res = await db(`correction_runs?on_conflict=id`, {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify(body),
    });
    if (!res.ok) return json({ error: "Falha ao salvar", detail: (await res.text()).slice(0, 200) }, 500);
    return json({ ok: true }, 200);
  }

  // ---------------- the one bridge to the quiz platform ----------------
  // Everything else in this file is quiz-agnostic. Replacing this action is
  // all it takes to feed the correction app from somewhere else (e.g. a
  // folder of scanned exams pushed by the local pipeline).
  if (action === "importFromQuiz") {
    const runId = String(p.runId || ""), quizId = String(p.quizId || "");
    if (!/^[a-z0-9-]{1,60}$/.test(runId)) return json({ error: "ID de correção inválido" }, 400);
    if (!quizId) return json({ error: "quizId obrigatório" }, 400);

    const quiz = (await rows(`quizzes?id=eq.${enc(quizId)}&select=*`))[0];
    if (!quiz) return json({ error: "Quiz não encontrado" }, 404);

    await db(`correction_runs?on_conflict=id`, {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({
        id: runId, title: p.title || quiz.title, source: quizId, created_by: who.email,
      }),
    });

    // questions (keep any barème already written for this run)
    const qs = (quiz.questions || []).map((q: any, i: number) => ({
      run_id: runId, question_id: q.id, prompt: q.prompt || "", position: i,
    }));
    if (qs.length) {
      await db(`correction_questions?on_conflict=run_id,question_id`, {
        method: "POST",
        headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
        body: JSON.stringify(qs),
      });
    }

    // last submission per (student, question) wins — same rule as the export
    // (paged: 13 of the 20 activities of 2026.2 have more than 1000 submissions, and a
    // single read silently dropped the NEWEST ones)
    const subs = await rowsAll(
      `submissions?quiz_id=eq.${enc(quizId)}` +
      `&select=student_name,student_email,question_id,answer,image_ids,created_at&order=created_at,id`,
    );
    const imgs = await rowsAll(`answer_images?quiz_id=eq.${enc(quizId)}&select=id,path&order=id`);
    const pathById: Record<string, string> = {};
    for (const r of imgs) pathById[String(r.id)] = r.path;

    const latest: Record<string, any> = {};
    for (const s of subs) {
      const key = (s.student_email || s.student_name || "anon").toLowerCase().trim();
      latest[`${key}::${s.question_id}`] = { ...s, key };
    }
    const items = Object.values(latest).map((s: any) => ({
      run_id: runId,
      question_id: s.question_id,
      student_key: s.key,
      student_name: s.student_name || "",
      student_email: s.student_email || "",
      typed_answer: s.answer || "",
      image_paths: (s.image_ids || []).map((id: any) => pathById[String(id)]).filter(Boolean),
    }));
    if (items.length) {
      const res = await db(`correction_items?on_conflict=run_id,question_id,student_key`, {
        method: "POST",
        headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
        body: JSON.stringify(items),
      });
      if (!res.ok) return json({ error: "Falha ao importar", detail: (await res.text()).slice(0, 200) }, 500);
    }
    return json({ ok: true, questions: qs.length, items: items.length }, 200);
  }

  // ---------------- barème ----------------
  if (action === "getRubric") {
    const runId = String(p.runId || "");
    const qs = await rows(
      `correction_questions?run_id=eq.${enc(runId)}&select=*&order=position`,
    );
    const cs = await rows(
      `correction_criteria?run_id=eq.${enc(runId)}&active=eq.true&select=*&order=question_id,position`,
    );
    const byQ: Record<string, any[]> = {};
    for (const c of cs) (byQ[c.question_id] ??= []).push(c);
    return json({
      ok: true,
      questions: qs.map((q: any) => ({
        ...q,
        criteria: byQ[q.question_id] || [],
        max: (byQ[q.question_id] || []).reduce((a: number, c: any) => a + (Number(c.points) || 0), 0),
      })),
    }, 200);
  }

  if (action === "saveRubric") {
    const runId = String(p.runId || ""), qid = String(p.questionId || "");
    if (!runId || !qid) return json({ error: "runId e questionId obrigatórios" }, 400);

    if (p.question) {
      await db(`correction_questions?on_conflict=run_id,question_id`, {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({
          run_id: runId, question_id: qid,
          prompt: p.question.prompt ?? "", reference: p.question.reference ?? "",
          guidance: p.question.guidance ?? "", position: p.question.position ?? 0,
        }),
      });
    }

    if (Array.isArray(p.criteria)) {
      for (const c of p.criteria) {
        if (!c || typeof c.key !== "string" || !/^[a-z0-9_]{1,60}$/.test(c.key)) {
          return json({ error: `Chave de critério inválida: ${c?.key}` }, 400);
        }
      }
      // Write the barème to this question — and to every SIBLING variant of the
      // same question type. Questions are named "v<N>_<type>" (one per exam
      // version); the 3 versions of a mould share ONE barème, so a save on any
      // version is mirrored onto all "v*_<type>" siblings and stays in sync,
      // without a separate duplication step. Each version keeps its own prompt
      // and reference (only the criteria are shared).
      const targets = [qid];
      const m = qid.match(/^v\d+_(.+)$/);
      if (m) {
        const suffix = m[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const sibRe = new RegExp(`^v\\d+_${suffix}$`);
        const allQ = await rows(`correction_questions?run_id=eq.${enc(runId)}&select=question_id`);
        for (const r of allQ) {
          const id = r.question_id as string;
          if (id !== qid && sibRe.test(id)) targets.push(id);
        }
      }
      // Criteria are never hard-deleted, only deactivated — an old proposal must
      // still be readable against the barème it was judged under.
      const keep = new Set(p.criteria.map((c: any) => c.key));
      for (const tq of targets) {
        const existing = await rows(
          `correction_criteria?run_id=eq.${enc(runId)}&question_id=eq.${enc(tq)}&select=key,active`,
        );
        for (const e of existing) {
          if (!keep.has(e.key) && e.active) {
            await db(
              `correction_criteria?run_id=eq.${enc(runId)}&question_id=eq.${enc(tq)}&key=eq.${enc(e.key)}`,
              { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ active: false }) },
            );
          }
        }
        const payload = p.criteria.map((c: any, i: number) => ({
          run_id: runId, question_id: tq, key: c.key,
          label: c.label || c.key, detail: c.detail || "",
          points: Number(c.points) || 0, position: i, active: true,
        }));
        if (payload.length) {
          const res = await db(`correction_criteria?on_conflict=run_id,question_id,key`, {
            method: "POST",
            headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
            body: JSON.stringify(payload),
          });
          if (!res.ok) return json({ error: "Falha ao salvar critérios", detail: (await res.text()).slice(0, 200) }, 500);
        }
      }
      return json({ ok: true, applied: targets.length }, 200);
    }
    return json({ ok: true }, 200);
  }


  // ---------------- the review queue ----------------
  if (action === "queue") {
    const runId = String(p.runId || ""), qid = String(p.questionId || "");
    if (!runId || !qid) return json({ error: "runId e questionId obrigatórios" }, 400);

    const q = (await rows(
      `correction_questions?run_id=eq.${enc(runId)}&question_id=eq.${enc(qid)}&select=*`,
    ))[0] || { prompt: "", reference: "", guidance: "" };
    const defs = await rows(
      `correction_criteria?run_id=eq.${enc(runId)}&question_id=eq.${enc(qid)}&active=eq.true&select=*&order=position`,
    );
    const items = await rows(
      `correction_items?run_id=eq.${enc(runId)}&question_id=eq.${enc(qid)}&select=*&order=cluster_key,student_name`,
    );
    if (!items.length) return json({ ok: true, question: q, criteria: defs, items: [] }, 200);

    // latest proposal and latest human decision per item, reduced in memory
    const base = `correction_items!inner(run_id,question_id)&correction_items.run_id=eq.${enc(runId)}` +
                 `&correction_items.question_id=eq.${enc(qid)}&order=created_at.asc`;
    const props = await rows(
      `correction_proposals?select=item_id,criteria,justification,model,source,created_at,${base}`,
    );
    const evs = await rows(
      `correction_events?select=item_id,kind,score,justification,criteria,actor_email,created_at,${base}`,
    );
    // replaced pages (table missing = none): the latest row per page says who and when
    const pvs = await rows(`page_versions?select=item_id,idx,by_email,at,restore,new_path,` +
                           base.replace("order=created_at.asc", "order=at.asc"));
    const lastPv: Record<string, any> = {}, madeBy: Record<string, boolean> = {};
    for (const r of pvs) {
      lastPv[`${r.item_id}:${r.idx}`] = r;
      if (!r.restore) madeBy[`${r.item_id}:${r.idx}:${r.new_path}`] = true;   // restorable images
    }
    const run = (await rows(`correction_runs?id=eq.${enc(runId)}&select=source`))[0];
    const canReplace = mayReplacePages(who, run);
    const lastProp: Record<string, any> = {};
    for (const r of props) lastProp[r.item_id] = r;
    const lastEv: Record<string, any> = {};
    // events are created_at.asc, so the last accept/override wins — unless a
    // later 'reopen' removes the grade again (item goes back to pending). All
    // rows are kept; this only decides which one is the CURRENT decision.
    for (const r of evs) {
      if (r.kind === "accept" || r.kind === "override") lastEv[r.item_id] = r;
      else if (r.kind === "reopen") delete lastEv[r.item_id];
    }

    // sign every scan in one batch call (15 min), like the quiz export does
    const allPaths = items.flatMap((i: any) => i.image_paths || []);
    const byPath: Record<string, string> = {};
    if (allPaths.length) {
      const sign = await storage(`object/sign/${BUCKET}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expiresIn: 900, paths: allPaths }),
      });
      if (sign.ok) {
        for (const s of await sign.json()) {
          const u = s.signedURL || s.signedUrl;
          if (u) byPath[s.path] = `${SUPA_URL}/storage/v1${u}`;
        }
      }
    }

    let out = items.map((i: any) => {
      const prop = lastProp[i.id] || null;
      const ev = lastEv[i.id] || null;
      const priced = priceProposal(prop?.criteria || {}, defs);
      const paths: string[] = i.image_paths || [];
      const shown = paths.map((_, k) => k).filter((k) => byPath[paths[k]]);
      return {
        id: i.id,
        studentKey: i.student_key, studentName: i.student_name, studentEmail: i.student_email,
        images: shown.map((k) => byPath[paths[k]]),
        pageIdx: shown,   // position of each shown image in image_paths (for replacePage)
        replaced: shown.map((k) => {
          const v = lastPv[`${i.id}:${k}`];
          return v && v.new_path === paths[k]
            ? { by: v.by_email, at: v.at, restore: v.restore === true, canRestore: !!madeBy[`${i.id}:${k}:${paths[k]}`] }
            : null;
        }),
        typedAnswer: i.typed_answer, transcription: i.transcription,
        transcriptionEdited: i.transcription_edited, clusterKey: i.cluster_key,
        // proposal: re-priced against the CURRENT barème on every load
        proposal: prop
          ? { criteria: prop.criteria, justification: prop.justification, model: prop.model,
              source: prop.source, score: priced.score, breakdown: priced.breakdown }
          : null,
        max: priced.max,
        // decision: frozen exactly as the human left it
        decision: ev
          ? { score: Number(ev.score), justification: ev.justification, criteria: ev.criteria,
              kind: ev.kind, by: ev.actor_email, at: ev.created_at }
          : null,
      };
    });

    // "alpha": straight alphabetical by student name — the easy way to find one
    // particular student's answer later. (default = grouped by answer/cluster,
    // which is the DB order cluster_key,student_name.)
    if (p.order === "alpha") {
      out.sort((a, b) =>
        (a.studentName || a.studentEmail || "").localeCompare(
          b.studentName || b.studentEmail || "", "pt-BR", { sensitivity: "base" }));
    }
    const graders: Record<string, string> = {};
    for (const st of await rows(`staff?select=email,name`)) graders[String(st.email).toLowerCase()] = st.name || "";
    return json({ ok: true, question: q, criteria: defs, items: out, graders, canReplace }, 200);
  }

  // ---------------- decisions (append-only) ----------------
  if (action === "commit") {
    const itemId = Number(p.itemId);
    if (!Number.isFinite(itemId)) return json({ error: "itemId inválido" }, 400);
    const kind = ["accept", "override", "reopen"].includes(p.kind) ? p.kind : "override";
    if (kind !== "reopen" && !Number.isFinite(Number(p.score))) {
      return json({ error: "score obrigatório" }, 400);
    }
    const item = (await rows(`correction_items?id=eq.${itemId}&select=run_id,question_id`))[0];
    if (!item) return json({ error: "Resposta não encontrada" }, 404);
    const defs = await rows(
      `correction_criteria?run_id=eq.${enc(item.run_id)}&question_id=eq.${enc(item.question_id)}` +
      `&active=eq.true&select=key,points`,
    );
    const rubric: Record<string, number> = {};
    for (const d of defs) rubric[d.key] = Number(d.points) || 0;

    // Several graders work on the same question at once: a grade is never
    // silently replaced. If someone else graded this answer after this grader
    // loaded it (p.seen = the decision time the page showed, null if pending),
    // the new grade is refused and the current one is returned.
    if (kind !== "reopen") {
      const evs = await rows(`correction_events?item_id=eq.${itemId}&kind=in.(accept,override,reopen)` +
                             `&select=kind,score,justification,criteria,actor_email,created_at&order=created_at.asc`);
      let curDec: any = null;
      for (const e of evs) curDec = e.kind === "reopen" ? null : e;
      if (curDec && curDec.actor_email !== who.email && curDec.created_at !== (p.seen ?? null)) {
        const nm = (await rows(`staff?email=eq.${enc(curDec.actor_email)}&select=name`))[0]?.name || curDec.actor_email;
        return json({
          error: "conflict", message: `${nm} já corrigiu esta resposta (nota ${curDec.score}); a sua nota não foi salva.`,
          decision: { score: Number(curDec.score), justification: curDec.justification, criteria: curDec.criteria,
                      kind: curDec.kind, by: curDec.actor_email, at: curDec.created_at },
        }, 409);
      }
    }

    const res = await db(`correction_events`, {
      method: "POST", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        item_id: itemId, kind,
        score: kind === "reopen" ? null : Number(p.score),
        justification: String(p.justification || "").slice(0, 4000),
        criteria: p.criteria || {},
        rubric,                       // the barème as it stood at this moment
        actor_email: who.email, actor_role: who.role,
      }),
    });
    if (!res.ok) return json({ error: "Falha ao registrar", detail: (await res.text()).slice(0, 200) }, 500);
    return json({ ok: true }, 200);
  }

  // Fix a transcription (no AI call: answers are never sent to an external model).
  if (action === "saveTranscription") {
    const itemId = Number(p.itemId);
    if (!Number.isFinite(itemId)) return json({ error: "itemId inválido" }, 400);
    if (typeof p.transcription !== "string" || p.transcription.length > 20000) {
      return json({ error: "Transcrição inválida" }, 400);
    }
    // From the teacher's local model (pre-correction): never over a human-fixed one.
    if (p.source === "model") {
      if (who.role !== "teacher") return json({ error: "Somente docentes" }, 403);
      const it = (await rows(`correction_items?id=eq.${itemId}&select=id,transcription_edited`))[0];
      if (!it) return json({ error: "Resposta não encontrada" }, 404);
      if (it.transcription_edited) return json({ error: "edited", message: "Transcrição já corrigida por uma pessoa." }, 409);
      const u = await db(`correction_items?id=eq.${itemId}`, {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ transcription: p.transcription }),
      });
      if (!u.ok) return json({ error: "Falha ao salvar a transcrição" }, 500);
      return json({ ok: true, transcription: p.transcription }, 200);
    }
    const item = (await rows(`correction_items?id=eq.${itemId}&select=id,transcription`))[0];
    if (!item) return json({ error: "Resposta não encontrada" }, 404);
    if (p.transcription !== item.transcription) {
      const u = await db(`correction_items?id=eq.${itemId}`, {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ transcription: p.transcription, transcription_edited: true }),
      });
      if (!u.ok) return json({ error: "Falha ao salvar a transcrição" }, 500);
      await db(`correction_events`, {
        method: "POST", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({
          item_id: itemId, kind: "transcription", justification: "transcrição corrigida",
          actor_email: who.email, actor_role: who.role,
        }),
      });
    }
    return json({ ok: true, transcription: p.transcription }, 200);
  }

  // Local-AI pre-correction (runs in the teacher's browser against their own model
  // server): one proposal = a verdict per criterion + a short comment, never a score.
  // Only for answers without a human decision; append-only (the newest one wins).
  if (action === "saveProposal") {
    const itemId = Number(p.itemId);
    if (!Number.isInteger(itemId) || itemId <= 0) return json({ error: "itemId inválido" }, 400);
    const it = (await rows(`correction_items?id=eq.${itemId}&select=id,run_id,question_id`))[0];
    if (!it) return json({ error: "Resposta não encontrada" }, 404);
    const defs = await rows(`correction_criteria?run_id=eq.${enc(it.run_id)}&question_id=eq.${enc(it.question_id)}` +
                            `&active=eq.true&select=key`);
    const v = p.criteria && typeof p.criteria === "object" ? p.criteria : {};
    const clean: Record<string, { met: boolean; note: string }> = {};
    for (const d of defs) {
      clean[d.key] = { met: v[d.key]?.met === true, note: String(v[d.key]?.note ?? "").slice(0, 400) };
    }
    const r = await db(`correction_proposals`, {
      method: "POST", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        item_id: itemId, criteria: clean,
        justification: String(p.justification ?? "").slice(0, 2000),
        model: String(p.model ?? "").slice(0, 120), source: "local",
      }),
    });
    if (!r.ok) return json({ error: "Falha ao salvar a proposta" }, 500);
    return json({ ok: true }, 200);
  }

  // ---------------- export ----------------
  if (action === "exportRows") {
    const runId = String(p.runId || "");
    const cur = await rows(
      `correction_current?run_id=eq.${enc(runId)}&select=*&order=student_name,question_id`,
    );
    const run = (await rows(`correction_runs?id=eq.${enc(runId)}&select=*`))[0] || {};
    const qs = await rows(`correction_questions?run_id=eq.${enc(runId)}&select=question_id&order=position`);
    return json({
      ok: true, run, questions: qs.map((q: any) => q.question_id), rows: cur,
    }, 200);
  }

  // ---------------- grade sheet (all students × all exams and activities) ----------------
  // The SAME grade as the student report: per answer the latest accept/override not
  // followed by a reopen; per student the sum over their answers (bonus included,
  // unanswered questions = 0), / nota_base × 100 with the run's rounding, capped at 100.
  // Runs without report settings use the report defaults (base = sum of the active
  // criteria, rounding "round"). Student -> matrícula: report_students, plus
  // student_emails for quiz answers (keyed by e-mail). Rows = the enrolled students
  // (student_access, test accounts excluded). Cell: number, "incompleta" (an answer
  // still has no grade) or null (no answer/booklet linked to this student).
  if (action === "gradesTable") {
    const [runs, rr, crit, items, links, emails, access] = await Promise.all([
      rowsAll(`correction_runs?select=id,title,source,created_at&order=created_at.asc,id.asc`),
      rowsAll(`report_runs?select=run_id,title,nota_base,grade_rounding&order=run_id`),
      rowsAll(`correction_criteria?active=eq.true&select=run_id,points&order=id`),
      rowsAll(`correction_items?select=id,run_id,student_key&order=id`),
      rowsAll(`report_students?select=run_id,matricula,student_key&order=run_id,matricula`),
      rowsAll(`student_emails?select=email,matricula&order=email`),
      rowsAll(`student_access?active=eq.true&preview=eq.false&select=matricula,nome&order=matricula`),
    ]);
    const evs = await rowsAll(`correction_events?kind=in.(accept,override,reopen)` +
                              `&select=item_id,kind,score&order=created_at.asc,id.asc`);
    const dec = new Map<number, number>();   // item -> current human score
    for (const e of evs) {
      if (e.kind === "reopen") dec.delete(e.item_id); else dec.set(e.item_id, Number(e.score));
    }
    const settings = new Map(rr.map((r: any) => [r.run_id, r]));
    const maxTotal = new Map<string, number>();
    for (const c of crit) maxTotal.set(c.run_id, (maxTotal.get(c.run_id) || 0) + (Number(c.points) || 0));
    const emailMat = new Map(emails.map((e: any) => [String(e.email).toLowerCase(), e.matricula]));
    const keyMat = new Map<string, string>();   // run|student_key -> matrícula
    for (const l of links) keyMat.set(`${l.run_id}|${l.student_key}`, l.matricula);
    // run -> matrícula -> its answers
    const byRun = new Map<string, Map<string, number[]>>();
    const unlinked = new Map<string, Set<string>>();   // run -> student keys with no matrícula
    for (const it of items) {
      const mat = keyMat.get(`${it.run_id}|${it.student_key}`) ||
                  emailMat.get(String(it.student_key).toLowerCase());
      if (!mat) {
        if (!unlinked.has(it.run_id)) unlinked.set(it.run_id, new Set());
        unlinked.get(it.run_id)!.add(it.student_key);
        continue;
      }
      if (!byRun.has(it.run_id)) byRun.set(it.run_id, new Map());
      const m = byRun.get(it.run_id)!;
      if (!m.has(mat)) m.set(mat, []);
      m.get(mat)!.push(it.id);
    }
    const outRuns: any[] = [], skipped: string[] = [];
    const grades: Record<string, Record<string, number | string>> = {};
    for (const r of runs) {
      const m = byRun.get(r.id);
      const st: any = settings.get(r.id);
      if (!m || !m.size) { skipped.push(st?.title || r.title); continue; }   // nobody linked (e.g. a test run)
      const base = st ? Number(st.nota_base) : (maxTotal.get(r.id) || 0);
      if (!(base > 0)) { skipped.push(st?.title || r.title); continue; }
      const rounding = st?.grade_rounding === "ceil" ? "ceil" : "round";
      outRuns.push({ id: r.id, title: st?.title || r.title, kind: r.source ? "atividade" : "prova",
                     base, rounding, date: r.created_at, unlinked: unlinked.get(r.id)?.size || 0 });
      for (const [mat, ids] of m) {
        let g: number | string;
        if (!ids.every((i) => dec.has(i))) g = "incompleta";
        else {
          const x = ids.reduce((s, i) => s + dec.get(i)!, 0) / base * 100;
          g = Math.min(100, rounding === "ceil" ? Math.ceil(x - 1e-9) : Math.round(x));
        }
        (grades[mat] ||= {})[r.id] = g;
      }
    }
    const known = new Set(access.map((a: any) => a.matricula));
    const students = access.map((a: any) => ({ matricula: a.matricula, nome: a.nome, grades: grades[a.matricula] || {} }));
    // linked to a run but not in the access list (should not happen; listed, not hidden)
    for (const mat of Object.keys(grades)) if (!known.has(mat)) students.push({ matricula: mat, nome: "", grades: grades[mat] });
    students.sort((a: any, b: any) => (a.nome || "~").localeCompare(b.nome || "~", "pt-BR"));
    return json({ ok: true, runs: outRuns, skipped, students }, 200);
  }

  // ---------------- student reports ("Minhas correções") ----------------
  // Any staff member may publish or hide a run's report. Publishing creates the
  // report_runs row if needed (title + nota_base default from the run) and links
  // every answer's e-mail to a matrícula through student_emails; questions with no
  // report_questions row fall back to the quiz statement's heading for the title.
  // Tables: supabase/student_reports.sql + supabase/report_publish.sql.
  if (action === "reportStatus" || action === "publishReport") {
    const runId = String(p.runId || "");
    const run = (await rows(`correction_runs?id=eq.${enc(runId)}&select=id,title`))[0];
    if (!run) return json({ error: "Correção não encontrada" }, 404);
    const items = await rowsAll(`correction_items?run_id=eq.${enc(runId)}&select=id,student_key,student_name&order=id`);
    const crit = await rows(`correction_criteria?run_id=eq.${enc(runId)}&active=eq.true&select=question_id,points`);
    const maxTotal = crit.reduce((s: number, c: any) => s + (Number(c.points) || 0), 0);
    const students: Record<string, string> = {};
    for (const it of items) students[it.student_key] = it.student_name || it.student_key;
    const keys = Object.keys(students);
    const map: Record<string, string> = {};
    for (let i = 0; i < keys.length; i += 100) {
      for (const r of await rows(`student_emails?email=in.${enc("(" + keys.slice(i, i + 100).map((k) => `"${k}"`).join(",") + ")")}&select=email,matricula`)) {
        map[r.email] = r.matricula;
      }
    }

    // per question: gabarito written? skills table mapped? (preparo.html, "Gabaritos e relatórios")
    const [cqs, rqs] = await Promise.all([
      rows(`correction_questions?run_id=eq.${enc(runId)}&select=question_id,position&order=position`),
      rows(`report_questions?run_id=eq.${enc(runId)}&select=question_id,numero,titulo,gabarito_html,feedback`),
    ]);
    const rqBy: Record<string, any> = {}; for (const r of rqs) rqBy[r.question_id] = r;
    const qstat = cqs.map((q: any) => {
      const r = rqBy[q.question_id];
      return { id: q.question_id, titulo: r ? r.titulo : "", gabarito: !!(r && String(r.gabarito_html || "").trim()),
               skills: !!(r && r.feedback && Array.isArray(r.feedback.skills) && r.feedback.skills.length) };
    });

    if (action === "publishReport") {
      const published = p.published === true;
      const existing = (await rows(`report_runs?run_id=eq.${enc(runId)}&select=run_id,published`))[0];
      // Decided 05/12/2026: a report is published only with its skills table (competências ->
      // criteria -> exercises); without it the student gets the cryptic raw-criteria list.
      // Reports already public keep working (hide / rename / base) as before.
      const noSkills = qstat.filter((q) => !q.skills).map((q) => q.id);
      if (published && !(existing && existing.published) && noSkills.length) {
        return json({ error: "sem_competencias", message: `Falta a tabela de competências em: ${noSkills.join(", ")}. ` +
          `Preencha em Preparação › Gabaritos e relatórios.` }, 400);
      }
      const body: any = { run_id: runId, published, published_by: who.email, published_at: new Date().toISOString() };
      if (!existing || p.title) body.title = String(p.title || run.title).slice(0, 200);
      if (!existing || p.notaBase !== undefined) {
        const nb = Number(p.notaBase ?? maxTotal);
        if (!(nb > 0)) return json({ error: "Nota base inválida" }, 400);
        body.nota_base = nb;
      }
      if (p.rounding === "round" || p.rounding === "ceil") body.grade_rounding = p.rounding;
      const res = await db(`report_runs?on_conflict=run_id`, {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(body),
      });
      if (!res.ok) return json({ error: "Falha ao salvar", detail: (await res.text()).slice(0, 200) }, 500);
      const links = keys.filter((k) => map[k]).map((k) => ({ run_id: runId, matricula: map[k], student_key: k }));
      if (links.length) {
        const r2 = await db(`report_students?on_conflict=run_id,matricula`, {
          method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
          body: JSON.stringify(links),
        });
        if (!r2.ok) return json({ error: "Falha ao vincular alunos", detail: (await r2.text()).slice(0, 200) }, 500);
      }
    }

    const rr = (await rows(`report_runs?run_id=eq.${enc(runId)}&select=*`))[0] || null;
    const linked = new Set((await rowsAll(`report_students?run_id=eq.${enc(runId)}&select=student_key&order=student_key`))
      .map((r: any) => r.student_key));
    // graded = items with a current human decision
    const evs = await rowsAll(`correction_events?select=item_id,kind,correction_items!inner(run_id)` +
                              `&correction_items.run_id=eq.${enc(runId)}&kind=in.(accept,override,reopen)&order=created_at.asc`);
    const dec: Record<string, boolean> = {};
    for (const e of evs) dec[e.item_id] = e.kind !== "reopen";
    const graded = Object.values(dec).filter(Boolean).length;
    const pubName = rr?.published_by
      ? ((await rows(`staff?email=eq.${enc(rr.published_by)}&select=name`))[0]?.name || rr.published_by) : "";
    return json({
      ok: true,
      report: rr ? { title: rr.title, notaBase: Number(rr.nota_base), published: !!rr.published,
                     rounding: rr.grade_rounding === "ceil" ? "ceil" : "round",
                     by: pubName, at: rr.published_at || null } : null,
      questions: qstat,
      // "ver como o aluno": the students already linked (matrícula + name of the answer)
      linkedStudents: (await rowsAll(`report_students?run_id=eq.${enc(runId)}&select=matricula,student_key&order=matricula`))
        .map((r: any) => ({ matricula: r.matricula, name: students[r.student_key] || r.student_key }))
        .sort((a: any, b: any) => String(a.name).localeCompare(String(b.name), "pt-BR")),
      defaults: { title: run.title, notaBase: maxTotal },
      items: items.length, graded, students: keys.length,
      linked: keys.filter((k) => linked.has(k) || map[k]).length,   // linked now or at the next publish
      unlinked: keys.filter((k) => !linked.has(k) && !map[k])
        .map((k) => ({ email: k, name: students[k] }))
        .sort((a, b) => a.name.localeCompare(b.name, "pt-BR")),
    }, 200);
  }

  // ---------------- page replacement ----------------
  if (action === "replacePage" || action === "restorePage") {
    const itemId = Number(p.itemId), idx = Number(p.index);
    if (!Number.isInteger(itemId) || itemId <= 0 || !Number.isInteger(idx) || idx < 0) {
      return json({ error: "Página inválida" }, 400);
    }
    const it = (await rows(`correction_items?id=eq.${itemId}&select=id,run_id,image_paths,transcription_edited`))[0];
    if (!it) return json({ error: "Resposta não encontrada" }, 404);
    const run = (await rows(`correction_runs?id=eq.${enc(it.run_id)}&select=source`))[0];
    if (!mayReplacePages(who, run)) {
      return json({ error: "forbidden", message: "Em provas, só docentes substituem páginas." }, 403);
    }
    const paths: string[] = Array.isArray(it.image_paths) ? [...it.image_paths] : [];
    if (idx >= paths.length) return json({ error: "Página inválida" }, 400);
    const cur = paths[idx];
    const hist = await rows(`page_versions?item_id=eq.${itemId}&idx=eq.${idx}&select=old_path,new_path,restore&order=at.asc`);
    // the replacement that produced an image (restores excluded: "Restaurar" walks back to the original)
    const madeFrom = (path: string) => hist.filter((h: any) => !h.restore && h.new_path === path).pop();

    let next = "", inliers: number | null = null, corr: number | null = null;
    if (action === "replacePage") {
      const bytes = (() => {
        try { return Uint8Array.from(atob(String(p.dataBase64 || "")), (c) => c.charCodeAt(0)); } catch { return null; }
      })();
      if (!bytes || bytes.length < 1000) return json({ error: "Imagem inválida" }, 400);
      if (bytes.length > 1_500_000) return json({ error: "Imagem muito grande" }, 413);
      // RIFF....WEBP: only the page produced by the browser's alignment step is accepted
      if (String.fromCharCode(...bytes.slice(0, 4)) !== "RIFF" || String.fromCharCode(...bytes.slice(8, 12)) !== "WEBP") {
        return json({ error: "Imagem inválida" }, 400);
      }
      inliers = Math.round(Number(p.inliers)); corr = Number(p.corr);
      if (!(inliers >= 40) || !(corr >= 0.25)) {
        return json({ error: "alinhamento", message: "Esta foto não parece ser esta página." }, 400);
      }
      // a fresh object: never overwrite (the previous image must stay restorable)
      let up: Response | null = null;
      for (let n = hist.length + 2; n < hist.length + 12; n++) {
        next = versionedPath(cur, n);
        up = await storage(`object/${BUCKET}/${next}`, {
          method: "POST", headers: { "Content-Type": "image/webp", "x-upsert": "false" }, body: bytes });
        if (up.ok) break;
        const t = await up.text();
        if (!/exist|duplicate|409/i.test(t) && up.status !== 409) {
          return json({ error: "Falha ao enviar a imagem", detail: t.slice(0, 200) }, 500);
        }
      }
      if (!up || !up.ok) return json({ error: "Falha ao enviar a imagem" }, 500);
    } else {
      const last = madeFrom(cur);
      if (!last) return json({ error: "Esta é a imagem original da página." }, 400);
      next = last.old_path;
    }

    paths[idx] = next;
    const upd = await db(`correction_items?id=eq.${itemId}`, {
      method: "PATCH", headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        image_paths: paths,
        // the old transcription described the old image (a person's edit is kept)
        ...(it.transcription_edited ? {} : { transcription: "" }),
      }),
    });
    const changed = upd.ok ? await upd.json().catch(() => []) : [];
    if (!upd.ok || !changed.length) return json({ error: "Falha ao atualizar a resposta" }, 500);
    const log = await db(`page_versions`, {
      method: "POST", headers: { Prefer: "return=representation" },
      body: JSON.stringify({ item_id: itemId, idx, old_path: cur, new_path: next, by_email: who.email,
                             inliers, corr, restore: action === "restorePage" }),
    });
    const at = log.ok ? (await log.json().catch(() => []))[0]?.at : new Date().toISOString();
    const sign = await storage(`object/sign/${BUCKET}/${next}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expiresIn: 900 }) });
    const s = sign.ok ? await sign.json().catch(() => ({})) : {};
    const u = s.signedURL || s.signedUrl;
    return json({
      ok: true, url: u ? `${SUPA_URL}/storage/v1${u}` : null,
      transcriptionCleared: !it.transcription_edited,
      replaced: { by: who.email, at, restore: action === "restorePage",
                  canRestore: action === "replacePage" || !!madeFrom(next) },
    }, 200);
  }

  // Every grade change of one answer, oldest first (accept / override / reopen),
  // with the grader's first name and the criteria met — read-only, any staff.
  if (action === "history") {
    const itemId = Number(p.itemId);
    if (!Number.isInteger(itemId) || itemId <= 0) return json({ error: "itemId inválido" }, 400);
    const it = (await rows(`correction_items?id=eq.${itemId}&select=run_id,question_id`))[0];
    if (!it) return json({ error: "Resposta não encontrada" }, 404);
    const [evs, crit, staff] = await Promise.all([
      rows(`correction_events?item_id=eq.${itemId}&kind=in.(accept,override,reopen)` +
           `&select=kind,score,criteria,justification,actor_email,created_at&order=created_at.asc&limit=500`),
      rows(`correction_criteria?run_id=eq.${enc(it.run_id)}&question_id=eq.${enc(it.question_id)}` +
           `&select=key,label,position&order=position.asc`),
      rows(`staff?select=email,name`),
    ]);
    const first: Record<string, string> = {};
    for (const s of staff) first[String(s.email).toLowerCase()] = String(s.name || s.email).trim().split(/\s+/)[0];
    return json({
      ok: true,
      criteria: crit.map((c: any) => ({ key: c.key, label: c.label ?? c.key })),
      events: evs.map((e: any) => ({
        kind: e.kind, at: e.created_at, by: first[String(e.actor_email).toLowerCase()] || e.actor_email,
        score: e.kind === "reopen" ? null : Number(e.score),
        met: e.kind === "reopen" ? [] : Object.keys(e.criteria || {}).filter((k) => e.criteria[k]?.met === true),
        justification: e.justification || "",
      })),
    }, 200);
  }

  // A quiz e-mail the roster does not know (personal Gmail, typo...): staff give the
  // matrícula once; it is checked against student_access and reused by every report.
  if (action === "linkStudent") {
    const email = String(p.email || "").toLowerCase().trim();
    const mat = String(p.matricula || "").replace(/\D/g, "");
    if (!email || !mat) return json({ error: "E-mail e matrícula obrigatórios" }, 400);
    const acc = (await rows(`student_access?matricula=eq.${enc(mat)}&select=nome`))[0];
    if (!acc) return json({ error: "Matrícula desconhecida (não está na lista de acesso)." }, 404);
    const res = await db(`student_emails?on_conflict=email`, {
      method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ email, matricula: mat }),
    });
    if (!res.ok) return json({ error: "Falha ao salvar", detail: (await res.text()).slice(0, 200) }, 500);
    // link it in every report already created for a run this e-mail answered
    const runs = new Set((await rows(`correction_items?student_key=eq.${enc(email)}&select=run_id`)).map((r: any) => r.run_id));
    const have = new Set((await rows(`report_runs?select=run_id`)).map((r: any) => r.run_id));
    const links = [...runs].filter((r) => have.has(r)).map((r) => ({ run_id: r, matricula: mat, student_key: email }));
    if (links.length) {
      await db(`report_students?on_conflict=run_id,matricula`, {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(links),
      });
    }
    return json({ ok: true, nome: acc.nome }, 200);
  }

  return json({ error: "Ação desconhecida" }, 400);
});
