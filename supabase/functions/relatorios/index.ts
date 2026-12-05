// ============================================================
//  Edge Function: relatorios — a student's own corrected exams ("Minhas correções")
//
//  Independent of the quiz backend (`submit`): deploying or changing this
//  function never affects a running quiz. Deploy with "Verify JWT" OFF, like
//  the others (the page sends no Supabase session; the check below is the gate).
//
//    { action:"report", matricula, code }
//      -> { ok, nome, exams:[ { runId, title, notaBase, points, maxPoints, grade,
//             kind, medianGrade, questions:[ { numero, titulo, score|null, max, missing, median, delta,
//                           grader, comentario, typed, enunciado,
//                           criteria:[{label,detail,pts,met}], scans:[url],
//                           gabaritoHtml } ] } ] }
//
//  Identity comes ONLY from matrícula + personal code (salted PBKDF2 hash in
//  student_access); everything returned is looked up from that verified
//  matrícula — nothing the page sends selects whose data is read. Failed
//  attempts are throttled per IP. Scans are short-lived signed URLs to the
//  images already in the private `answers` bucket (no copies, no PDFs).
//  Tables: supabase/student_reports.sql, supabase/report_access.sql (+ the
//  existing correction_* tables). Successful accesses are logged (matrícula + time).
//
//  Staff view (admin page), gated by a Google session + the `staff` allowlist
//  (same check as the correction function; Authorization: Bearer <token>):
//    { action:"staffList" }            -> { ok, runs:[{runId,title,published}],
//                                           students:[{matricula,nome,grades:{runId: n|null}}] }
//    { action:"staffNewCode", matricula } -> { ok, nome, code }  [teacher] replaces a lost
//                                       access code (the old one stops working; only
//                                       the hash is stored — the new code is shown once)
//    { action:"staffReport", matricula } -> same payload as "report", unpublished
//                                           documents included (exam.published=false)
//  Staff views are logged in staff_report_views (supabase/staff_views.sql), never in
//  report_access; no access code is ever read or returned.
// ============================================================

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
};
const SUPA_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const BUCKET = "answers";
const FAIL_MAX_IP = 100;       // failed attempts per IP (high: a campus NAT is shared by a whole class;
                               // with ~8e14 possible codes, guessing stays hopeless)...
const FAIL_WINDOW_SEC = 900;   // ...per 15 minutes
const URL_TTL_SEC = 3600;      // scan links: 1 hour (the page loads them at once)
const DUMMY_SALT = "00000000000000000000000000000000";

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json" } });
}
function db(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${SUPA_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
}
async function rows(path: string): Promise<any[]> {
  const r = await db(path);
  if (!r.ok) throw new Error(`db ${r.status}: ${path.split("?")[0]}`);
  return await r.json();
}
// PostgREST returns at most 1000 rows per request (a bigger `limit` is ignored):
// page through, or the class statistics would be computed on part of the class.
async function rowsAll(path: string): Promise<any[]> {
  const out: any[] = [];
  for (let off = 0; ; off += 1000) {
    const r = await rows(`${path}&limit=1000&offset=${off}`);
    out.push(...r);
    if (r.length < 1000) return out;
  }
}
const inList = (xs: (string | number)[]) => `(${xs.map((x) => `"${String(x).replace(/"/g, "")}"`).join(",")})`;

// ---------- rate limiting (shared rate_limit table, failures only) ----------
function clientIp(req: Request): string {
  return (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
}
async function failCount(bucket: string): Promise<number> {
  const since = new Date(Date.now() - FAIL_WINDOW_SEC * 1000).toISOString();
  const r = await db(`rate_limit?bucket=eq.${encodeURIComponent(bucket)}&created_at=gte.${encodeURIComponent(since)}&select=id`,
    { headers: { Prefer: "count=exact", Range: "0-0" } });
  return parseInt(r.headers.get("content-range")?.split("/")[1] ?? "0", 10) || 0;
}
async function failHit(bucket: string): Promise<void> {
  await db(`rate_limit`, { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ bucket }) });
}

// ---------- code check ----------
const normMatricula = (m: unknown) => (typeof m === "string" ? m : "").replace(/\D/g, "").slice(0, 20);
const normCode = (c: unknown) => (typeof c === "string" ? c : "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 40);
function hexToBytes(h: string): Uint8Array {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substring(2 * i, 2 * i + 2), 16);
  return out;
}
async function pbkdf2Hex(code: string, saltHex: string, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(code), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: hexToBytes(saltHex), iterations }, key, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// ---------- signing (one batch call) ----------
async function signAll(paths: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!paths.length) return out;
  const r = await fetch(`${SUPA_URL}/storage/v1/object/sign/${BUCKET}`, {
    method: "POST",
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json" },
    body: JSON.stringify({ expiresIn: URL_TTL_SEC, paths }),
  });
  for (const s of (r.ok ? await r.json() : [])) {
    const u = s.signedURL || s.signedUrl;
    if (u) out[s.path] = `${SUPA_URL}/storage/v1${u}`;
  }
  return out;
}

// ---------- class context: medians over every graded booklet of the run ----------
// (aggregate numbers only — no other student's data leaves this function)
// ---------- staff auth (identical model to the correction function) ----------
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
async function authStaff(req: Request): Promise<{ email: string; role: string } | null> {
  const email = await verifiedEmail(req);
  if (!email) return null;
  const r = await rows(`staff?email=eq.${encodeURIComponent(email)}&select=role`);
  return r[0]?.role ? { email, role: r[0].role } : null;
}
async function allRows(path: string): Promise<any[]> {          // PostgREST caps at 1000 rows
  const out: any[] = [];
  for (let off = 0; ; off += 1000) {
    const page = await rows(`${path}&limit=1000&offset=${off}`);
    out.push(...page);
    if (page.length < 1000) return out;
  }
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const v = [...xs].sort((a, b) => a - b), m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const qtype = (qid: string) => qid.replace(/^v\d+_/, "");   // shared across versions
// The grade shown: points / nota_base * 100, capped at 100, rounded as the run says.
// report_runs.grade_rounding (supabase/report_rounding.sql): "round" (default, nearest) or
// "ceil" (up — matches the official grade sheet, e.g. Prova 2). Runs are read with select=*,
// so a database without the column simply keeps "round".
function toGrade(points: number, base: number, rounding?: string): number {
  const x = (points / base) * 100;
  return Math.min(100, rounding === "ceil" ? Math.ceil(x - 1e-9) : Math.round(x));
}
async function classStats(runId: string, base: number, rounding?: string) {
  const items = await rowsAll(`correction_items?run_id=eq.${encodeURIComponent(runId)}&select=id,question_id,student_key&order=id`);
  const evs: any[] = [];
  for (let i = 0; i < items.length; i += 150) {   // keep the URL short
    evs.push(...await rowsAll(`correction_events?item_id=in.${inList(items.slice(i, i + 150).map((x) => x.id))}` +
      `&kind=in.(accept,override,reopen)&select=item_id,kind,score,criteria&order=created_at.asc,id.asc`));
  }
  const dec: Record<string, number> = {}, decCrit: Record<string, any> = {};
  for (const e of evs) {
    if (e.kind === "reopen") { delete dec[e.item_id]; delete decCrit[e.item_id]; }
    else { dec[e.item_id] = Number(e.score); decCrit[e.item_id] = e.criteria || {}; }
  }
  // share of graded answers meeting each criterion: { question_id: { key: [met, n] } }
  const critRate: Record<string, Record<string, [number, number]>> = {};
  const byType: Record<string, number[]> = {}, byStudent: Record<string, { pts: number; n: number; graded: number }> = {};
  for (const it of items) {
    const st = (byStudent[it.student_key] ||= { pts: 0, n: 0, graded: 0 });
    st.n++;
    if (it.id in dec) {
      st.graded++; st.pts += dec[it.id];
      const qr = (critRate[it.question_id] ||= {});
      for (const [k, v] of Object.entries(decCrit[it.id] as Record<string, any>)) {
        const r = (qr[k] ||= [0, 0]); r[1]++; if (v && v.met) r[0]++;
      }
      (byType[qtype(it.question_id)] ||= []).push(dec[it.id]);
    }
  }
  const gradeOf = (s: { pts: number; n: number; graded: number }) =>
    s.graded === s.n && s.n > 0 ? toGrade(s.pts, base, rounding) : null;
  const grades = Object.values(byStudent).map(gradeOf).filter((g): g is number => g !== null);
  const gradeByKey: Record<string, number | null> = {};
  for (const [k, st] of Object.entries(byStudent)) gradeByKey[k] = gradeOf(st);
  const byTypeMed: Record<string, number | null> = {};
  for (const [t, xs] of Object.entries(byType)) byTypeMed[t] = median(xs);
  return { medianGrade: median(grades), byType: byTypeMed, critRate, gradeByKey };
}

// ---------- one exam or activity, for one verified student ----------
// Exams: the student's own booklet questions (their version). Activities (quizzes,
// correction_runs.source = quiz id): ALL questions of the quiz, with the statement,
// and the ones the student did not answer shown as 0 / "não respondida".
// studentKey null = an activity the student did not send ("blank"): every question with its
// statement, criteria, gabarito and exercises, no score and no grade (notSubmitted: true),
// so every student can study every activity. Exams are never built blank.
const headingTitle = (prompt: string) => {
  const m = String(prompt || "").match(/^\s*#+\s*(?:\d+\s*[.)]\s*)?(.+?)\s*$/m);
  return m ? m[1].replace(/[*_`$]/g, "").trim() : "";
};
async function buildExam(run: any, studentKey: string | null) {
  const rid = encodeURIComponent(run.run_id);
  const blank = studentKey === null;
  const items = blank ? [] : await rows(`correction_items?run_id=eq.${rid}` +
    `&student_key=eq.${encodeURIComponent(studentKey!)}&select=id,question_id,image_paths,typed_answer`);
  if (!items.length && !blank) return null;
  const [evs, crit, rq, cq, cr, staff] = await Promise.all([
    items.length ? rows(`correction_events?item_id=in.${inList(items.map((i) => i.id))}&kind=in.(accept,override,reopen)` +
      `&select=item_id,kind,score,criteria,rubric,justification,actor_email,created_at&order=created_at.asc`) : Promise.resolve([]),
    rows(`correction_criteria?run_id=eq.${rid}&active=eq.true&select=question_id,key,label,detail,points,position`),
    rows(`report_questions?run_id=eq.${rid}&select=question_id,numero,titulo,gabarito_html,feedback`),
    rows(`correction_questions?run_id=eq.${rid}&select=question_id,prompt,position&order=position.asc`),
    rows(`correction_runs?id=eq.${rid}&select=source`),
    rows(`staff?select=email,name`),
  ]);
  const isQuiz = !!(cr[0] && cr[0].source);
  if (blank && !isQuiz) return null;
  // current decision per item: latest accept/override not followed by a reopen
  const dec: Record<string, any> = {};
  for (const e of evs) {
    if (e.kind === "reopen") delete dec[e.item_id];
    else dec[e.item_id] = e;
  }
  const staffName: Record<string, string> = {};
  // first name only: students see "Corrigida por Pedro", never the staff member's full name
  for (const s of staff) staffName[String(s.email).toLowerCase()] = String(s.name || "").trim().split(/\s+/)[0] || "";
  const qmeta: Record<string, any> = {};
  for (const q of rq) qmeta[q.question_id] = q;
  const cqmeta: Record<string, any> = {};
  for (const q of cq) cqmeta[q.question_id] = q;
  const itemOf: Record<string, any> = {};
  for (const it of items) itemOf[it.question_id] = it;
  // which questions to show: exam = the booklet's; activity = every question of the quiz
  const qids: string[] = isQuiz ? cq.map((q) => q.question_id) : items.map((i) => i.question_id);

  // sign scans + gabarito assets in one call
  const assetRe = /\{\{asset:([A-Za-z0-9_\-./]+)\}\}/g;
  const paths = new Set<string>();
  for (const it of items) for (const p of (it.image_paths || [])) paths.add(p);
  for (const q of rq) for (const m of String(q.gabarito_html || "").matchAll(assetRe)) {
    if (m[1].startsWith("relatorios/")) paths.add(m[1]);   // only report assets, never other objects
  }
  const base = Number(run.nota_base) || 0;
  const [url, stats] = await Promise.all([signAll([...paths]), base > 0 ? classStats(run.run_id, base, run.grade_rounding) : null]);

  let points = 0, maxPoints = 0, allGraded = true;
  const questions = qids.map((qid) => {
    const it = itemOf[qid];
    const d = it ? dec[it.id] : null;
    const meta = qmeta[qid] || {};
    const cqm = cqmeta[qid] || {};
    // The CURRENT barème (labels, points, max) with the grader's ticks. A grade
    // given under an earlier barème keeps its frozen score; its ticks map by key.
    const qcrit = crit.filter((c) => c.question_id === qid)
      .sort((a, b) => (a.position ?? 99) - (b.position ?? 99));
    const criteria = qcrit.map((c) => ({
      key: c.key, label: c.label ?? c.key, detail: c.detail ?? "",
      pts: Number(c.points), met: !!(d?.criteria?.[c.key]?.met),
    }));
    const max = criteria.reduce((s, c) => s + c.pts, 0);
    const sumMet = criteria.reduce((s, c) => s + (c.met ? c.pts : 0), 0);
    const missing = !it;                                   // activity question not answered
    const score = missing ? (blank ? null : 0) : (d ? Number(d.score) : null);
    if (score === null) allGraded = false; else { points += score; maxPoints += max; }
    const gab = String(meta.gabarito_html || "").replace(assetRe, (_m, p) => url[p] || "");
    return {
      qid,                                                 // internal (skills table), removed below
      numero: meta.numero ?? ((cqm.position ?? 0) + 1),
      titulo: meta.titulo ?? (headingTitle(cqm.prompt) || qid),
      score, max, missing, delta: (score === null || missing) ? 0 : Math.round((score - sumMet) * 100) / 100,
      median: stats ? (stats.byType[qtype(qid)] ?? null) : null,
      grader: d ? (staffName[String(d.actor_email).toLowerCase()] || "") : "",
      // the grader's comment (the "Justificativa" box): shown on EXAMS only; on activities it
      // is a note for staff (often the model's pre-correction note) and never leaves the server
      comentario: (!isQuiz && d) ? String(d.justification || "").trim() : "",
      criteria, scans: ((it && it.image_paths) || []).map((p: string) => url[p]).filter(Boolean),
      typed: (it && it.typed_answer) || "",                // quizzes: the typed part of the answer
      enunciado: isQuiz ? (cqm.prompt || "") : "",          // quizzes: the statement (no scan carries it)
      gabaritoHtml: gab,
      bonus: !!(meta.feedback && meta.feedback.bonus),     // extra-credit question (feedback.bonus)
      feedback: meta.feedback || null,                     // skills + homework exercises (activities)
      // exercises for the skills NOT fully met in this question (all of them if unanswered)
      praticar: mergeEx(((meta.feedback && meta.feedback.skills) || [])
        .filter((k: any) => missing || k.crit.some((key: string) => criteria.some((c) => c.key === key && !c.met)))
        .map((k: any) => k.ex)),
    };
  }).sort((a, b) => a.numero - b.numero);

  const grade = allGraded && base > 0 ? toGrade(points, base, run.grade_rounding) : null;
  const summary = (grade !== null || blank) && questions.some((q) => q.feedback) ? skillTable(questions, stats ? stats.critRate : {}) : null;
  for (const q of questions) { delete (q as any).feedback; delete (q as any).qid; }
  return { runId: run.run_id, title: run.title, kind: isQuiz ? "atividade" : "prova", notaBase: base,
           rounding: run.grade_rounding === "ceil" ? "ceil" : "round", notSubmitted: blank,
           points, maxPoints, grade, medianGrade: stats ? stats.medianGrade : null, questions, summary };
}

// ---------- skills table (activities) ----------
// Deterministic: report_questions.feedback (checked by the teacher) groups each
// question's criteria into skills, each with homework exercises [["06",[2,3]], ...].
// A skill shared by several questions is pooled; c6 ("Justificativa clara", on every
// question) is pooled across the answered questions as its own skill. Every skill is
// listed with the points the student got on it, best first (share of points met;
// ties: more points first, then question order; skills with no data — only in
// unanswered questions — last). `alem`: the activity's extension exercises (shown to
// the strongest students). `start`: 2 skills to begin with, each with its first
// exercise — the missed ones (under 90%) most of the class got right (class share of
// the skill's points met), completed with skills of unanswered questions the same way.
// Two different exercises (the second skill moves to its next one if needed).
// The page shows it, with the list folded, when the grade is below 50.
type Ex = [string, number[]][];
function mergeEx(lists: Ex[]): Ex {
  const by = new Map<string, Set<number>>();
  for (const l of lists) for (const [lista, ns] of (l || [])) {
    const set = by.get(lista) || new Set<number>(); by.set(lista, set);
    for (const n of ns) set.add(n);
  }
  // homework lists first ("01".."09", "DN"), then activity questions ("@<runId>")
  return [...by.entries()].sort((a, b) => (+a[0].startsWith("@") - +b[0].startsWith("@")) || a[0].localeCompare(b[0]))
    .map(([l, set]) => [l, [...set].sort((a, b) => a - b)] as [string, number[]]);
}
const C6_NAME = "Redação clara e justificativas";
const C6_TIP = "Comece dizendo o que vai demonstrar, justifique cada passo e escreva fórmulas e frases com cuidado.";
// presentation criteria: no skill of their own, they all go to the generic row above
const CLARITY = new Set(["Justificativa clara", "Redação clara", "Notação correta", "Apresentação clara",
  "Um passo por vez", "Lei em cada passo", "Definições claras", "Definições precisas", "Explicação clara",
  "Argumentação clara"]);
function skillTable(questions: any[], critRate: Record<string, Record<string, [number, number]>>) {
  type Sk = { id: string; nome: string; earned: number; possible: number; ex: Ex[]; order: number;
              cNum?: number; cDen?: number; bonus?: boolean };
  const skills = new Map<string, Sk>();
  const c6: Sk = { id: "c6", nome: C6_NAME, earned: 0, possible: 0, ex: [], order: 1e6 };
  let order = 0;
  const alem: Ex[] = [];
  for (const q of questions) {
    const fb = q.feedback;
    if (!fb) continue;
    if (fb.alem) alem.push(fb.alem);
    const byKey: Record<string, any> = {};
    for (const c of q.criteria) byKey[c.key] = c;
    for (const sk of fb.skills || []) {
      const cur: Sk = skills.get(sk.id) || { id: sk.id, nome: sk.nome, earned: 0, possible: 0, ex: [] as Ex[], order: order++ };
      cur.bonus = (cur.bonus ?? true) && !!q.bonus;         // bonus skill = trained ONLY by bonus questions
      for (const k of sk.crit) {
        const c = byKey[k]; if (!c) continue;
        if (!q.missing) { cur.possible += c.pts; if (c.met) cur.earned += c.pts; }
        const r = critRate[q.qid]?.[k];
        if (r && r[1]) { cur.cNum = (cur.cNum || 0) + c.pts * r[0] / r[1]; cur.cDen = (cur.cDen || 0) + c.pts; }
      }
      cur.ex.push(sk.ex); skills.set(sk.id, cur);
    }
    // the presentation criteria no skill claims ("Justificativa clara", "Redação clara", ...);
    // older runs: c6 when nothing else matches
    // Saved from preparo.html: `clareza` lists them explicitly (menu "Redação / justificativa").
    const mapped = new Set((fb.skills || []).flatMap((sk: any) => sk.crit));
    const clar = Array.isArray(fb.clareza)
      ? q.criteria.filter((c: any) => fb.clareza.includes(c.key) && !mapped.has(c.key))
      : q.criteria.filter((c: any) => CLARITY.has(c.label) && !mapped.has(c.key));
    if (!Array.isArray(fb.clareza) && !clar.length && byKey["c6"] && !mapped.has("c6")) clar.push(byKey["c6"]);
    if (!q.missing) for (const c of clar) { c6.possible += c.pts; if (c.met) c6.earned += c.pts; }
  }
  const all = [...skills.values(), ...(c6.possible ? [c6] : [])];
  const ratio = (s: Sk) => s.possible ? s.earned / s.possible : -1;
  const list = all.sort((a, b) => ratio(b) - ratio(a) || b.possible - a.possible || a.order - b.order).map((s) => ({
    nome: s.nome, earned: s.earned, possible: s.possible,          // possible 0 = not answered
    ...(s.bonus ? { bonus: true } : {}),                           // not counted as "a melhorar"
    ex: s.id === "c6" ? [] : mergeEx(s.ex), dica: s.id === "c6" ? C6_TIP : undefined,
  }));
  const classRate = (s: Sk) => s.cDen ? s.cNum! / s.cDen : 0;
  const byRate = (a: Sk, b: Sk) => classRate(b) - classRate(a) || a.order - b.order;
  const cand = all.filter((s) => s.id !== "c6" && !s.bonus);   // never start with a bonus skill
  const start = [
    ...cand.filter((s) => s.possible > 0 && s.earned < 0.9 * s.possible).sort(byRate),
    ...cand.filter((s) => s.possible === 0).sort(byRate),
  ].slice(0, 2);
  const used = new Set<string>();
  const startOut = start.map((s) => {
    const opts = mergeEx(s.ex).flatMap(([l, ns]) => ns.map((n) => [l, n] as [string, number]));
    const pick = opts.find(([l, n]) => !used.has(`${l}-${n}`)) || opts[0];
    used.add(`${pick[0]}-${pick[1]}`);
    return { nome: s.nome, ex: [[pick[0], [pick[1]]]] as Ex };
  });
  return { skills: list, alem: mergeEx(alem), start: startOut };
}

// ---------- the documents one student sees ----------
// Their own corrected exams/activities (report_students), plus — blank — every activity
// they did not send. Published runs only, unless `all` (staff view, test accounts).
async function studentExams(mat: string, all: boolean, staffView = false): Promise<any[]> {
  const [links, runs0] = await Promise.all([
    rows(`report_students?matricula=eq.${encodeURIComponent(mat)}&select=run_id,student_key`),
    rows(`report_runs?select=*&order=created_at.asc`),
  ]);
  const runs = await byDateDesc(runs0.filter((r) => all || r.published));
  const quiz = new Set(runs.length ? (await rows(`correction_runs?id=in.${inList(runs.map((r) => r.run_id))}&select=id,source`))
    .filter((r) => r.source).map((r) => r.id) : []);
  const exams: any[] = [];
  for (const run of runs) {
    const link = links.find((l) => l.run_id === run.run_id);
    if (!link && !quiz.has(run.run_id)) continue;
    const ex = await buildExam(run, link ? link.student_key : null);
    if (ex) exams.push(staffView ? { ...ex, published: !!run.published } : ex);
  }
  return exams;
}

// ---------- lazy loading: the list of documents (light) + one document in full ----------
// The page used to receive every document fully built (signed scans, class statistics, ...),
// which made opening the report slow. Now it gets the list (title, grade) and the selected
// document; the others are built when their tab is opened ("doc" / "staffDoc").
async function studentDocList(mat: string, all: boolean, staffView = false) {
  const [links, runs0] = await Promise.all([
    rows(`report_students?matricula=eq.${encodeURIComponent(mat)}&select=run_id,student_key`),
    rows(`report_runs?select=*&order=created_at.asc`),
  ]);
  const runs = await byDateDesc(runs0.filter((r) => all || r.published));
  if (!runs.length) return { runs, docs: [] as any[], keyOf: {} as Record<string, string | null> };
  const quiz = new Set((await rows(`correction_runs?id=in.${inList(runs.map((r) => r.run_id))}&select=id,source`))
    .filter((r) => r.source).map((r) => r.id));
  const keyOf: Record<string, string | null> = {};
  for (const run of runs) {
    const link = links.find((l) => l.run_id === run.run_id);
    if (link) keyOf[run.run_id] = link.student_key; else if (quiz.has(run.run_id)) keyOf[run.run_id] = null;
  }
  const shown = runs.filter((r) => r.run_id in keyOf);
  // the student's own grade per document (same rule as buildExam: every answer graded)
  const pairs = shown.filter((r) => keyOf[r.run_id] !== null);
  const items = pairs.length ? await allRows(`correction_items?select=id,run_id,student_key` +
    `&run_id=in.${inList(pairs.map((r) => r.run_id))}&student_key=in.${inList([...new Set(pairs.map((r) => keyOf[r.run_id]!))])}`) : [];
  const mine = items.filter((it) => keyOf[it.run_id] === it.student_key);
  const evs = mine.length ? await allRows(`correction_events?item_id=in.${inList(mine.map((i) => i.id))}` +
    `&kind=in.(accept,override,reopen)&select=item_id,kind,score&order=created_at.asc`) : [];
  const dec: Record<string, any> = {};
  for (const e of evs) { if (e.kind === "reopen") delete dec[e.item_id]; else dec[e.item_id] = e; }
  const docs = shown.map((run) => {
    const key = keyOf[run.run_id];
    const doc: any = { runId: run.run_id, title: run.title, kind: quiz.has(run.run_id) ? "atividade" : "prova",
                       notSubmitted: key === null, grade: null };
    if (key !== null) {
      const its = mine.filter((i) => i.run_id === run.run_id);
      const base = Number(run.nota_base) || 0;
      if (its.length && base > 0 && its.every((i) => dec[i.id])) {
        doc.grade = toGrade(its.reduce((s, i) => s + Number(dec[i.id].score), 0), base, run.grade_rounding);
      }
    }
    if (staffView) doc.published = !!run.published;
    return doc;
  });
  return { runs, docs, keyOf };
}

async function oneDoc(L: { runs: any[]; keyOf: Record<string, string | null> }, runId: string | undefined,
                      staffView = false) {
  const run = L.runs.find((r) => r.run_id === runId && r.run_id in L.keyOf) ||
              L.runs.find((r) => r.run_id in L.keyOf);
  if (!run) return null;
  const ex = await buildExam(run, L.keyOf[run.run_id]);
  return ex ? (staffView ? { ...ex, published: !!run.published } : ex) : null;
}

// ---------- staff view (admin page) ----------
// Exams first, then activities; each newest first, by the date of the exam/activity itself (correction_runs.created_at
// = the quiz's opening / the exam day), not by when its report was created.
async function byDateDesc(runs: any[]): Promise<any[]> {
  // exams first (Prova 2, Prova 1, ...), then the activities; each group newest first
  if (!runs.length) return runs;
  const when: Record<string, string> = {}, quiz: Record<string, boolean> = {};
  for (const r of await rows(`correction_runs?id=in.${inList(runs.map((r) => r.run_id))}&select=id,created_at,source`)) {
    when[r.id] = r.created_at || ""; quiz[r.id] = !!r.source;
  }
  return [...runs].sort((a, b) => (+!!quiz[a.run_id] - +!!quiz[b.run_id]) ||
    String(when[b.run_id] || b.created_at || "").localeCompare(String(when[a.run_id] || a.created_at || "")));
}

async function staff(req: Request, p: Record<string, any>): Promise<Response> {
  const who = await authStaff(req);
  if (!who) return json({ error: "denied", message: "Acesso restrito à equipe (entre com a conta Google autorizada)." }, 403);
  const runs = await byDateDesc(await rows(`report_runs?select=*&order=created_at.asc`));

  // A student lost their code: codes are stored only as a salted hash, so a lost one
  // cannot be recovered — a teacher issues a NEW one (shown once, here) instead.
  if (p.action === "staffNewCode") {
    if (who.role !== "teacher") return json({ error: "denied", message: "Somente docentes geram códigos." }, 403);
    const m = normMatricula(p.matricula);
    if (!m) return json({ error: "missing", message: "Informe a matrícula." }, 400);
    const acc = (await rows(`student_access?matricula=eq.${encodeURIComponent(m)}&preview=eq.false&select=matricula,nome`))[0];
    if (!acc) return json({ error: "not_found", message: "Matrícula sem acesso cadastrado." }, 404);
    const ALPH = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";      // no 0/O, 1/I/L: read aloud or copied by hand
    let code = "";
    while (code.length < 10) {                         // rejection sampling: no modulo bias
      for (const b of crypto.getRandomValues(new Uint8Array(16))) {
        if (b < 248 && code.length < 10) code += ALPH[b % 31];
      }
    }
    const salt = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    const hash = await pbkdf2Hex(normCode(code), salt, 100000);
    const r = await db(`student_access?matricula=eq.${encodeURIComponent(m)}`, {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ code_salt: salt, code_hash: hash, iterations: 100000, active: true }),
    });
    if (!r.ok) return json({ error: "db", message: "Falha ao salvar o novo código." }, 500);
    console.log("staffNewCode", who.email, m);           // who reset whose code (function logs)
    return json({ ok: true, nome: acc.nome, matricula: m, code: code.slice(0, 5) + "-" + code.slice(5) }, 200);
  }

  if (p.action === "staffList") {
    const [students, links] = await Promise.all([
      allRows(`student_access?active=eq.true&preview=eq.false&select=matricula,nome&order=matricula`),
      allRows(`report_students?select=run_id,matricula,student_key&order=run_id,matricula`),
    ]);
    const stats: Record<string, Record<string, number | null>> = {};
    for (const r of runs) {
      const base = Number(r.nota_base) || 0;
      stats[r.run_id] = base > 0 ? (await classStats(r.run_id, base, r.grade_rounding)).gradeByKey : {};
    }
    const byMat: Record<string, Record<string, number | null>> = {};
    for (const l of links) (byMat[l.matricula] ||= {})[l.run_id] = stats[l.run_id]?.[l.student_key] ?? null;
    return json({ ok: true,
      runs: runs.map((r) => ({ runId: r.run_id, title: r.title, published: !!r.published })),
      students: students
        .map((s) => ({ matricula: s.matricula, nome: s.nome, grades: byMat[s.matricula] || {} }))
        .sort((a, b) => String(a.nome).localeCompare(String(b.nome), "pt-BR", { sensitivity: "base" })),
    }, 200);
  }

  // staffDoc: one document of one student (lazy tabs)
  if (p.action === "staffDoc") {
    const m = normMatricula(p.matricula);
    if (!m) return json({ error: "missing", message: "Informe a matrícula." }, 400);
    const L = await studentDocList(m, true, true);
    const ex = await oneDoc(L, String(p.runId || ""), true);
    if (!ex || ex.runId !== p.runId) return json({ error: "not_found", message: "Documento não encontrado." }, 404);
    return json({ ok: true, exam: ex }, 200);
  }

  // staffReport: one student's documents, published or not
  const mat = normMatricula(p.matricula);
  if (!mat) return json({ error: "missing", message: "Informe a matrícula." }, 400);
  const acc = (await rows(`student_access?matricula=eq.${encodeURIComponent(mat)}&select=matricula,nome`))[0];
  const links = await rows(`report_students?matricula=eq.${encodeURIComponent(mat)}&select=run_id,student_key`);
  if (!acc && !links.length) return json({ error: "not_found", message: "Matrícula não encontrada." }, 404);
  try {                                    // who looked at whose report (staff only; never report_access)
    const r = await db(`staff_report_views`, { method: "POST", headers: { Prefer: "return=minimal" },
                                               body: JSON.stringify({ staff_email: who.email, matricula: mat }) });
    if (!r.ok) console.error("staff_report_views", r.status);
  } catch (e) { console.error("staff_report_views", e); }
  if (p.lazy && acc) {                              // list + the requested (or first) document
    const L = await studentDocList(mat, true, true);
    return json({ ok: true, nome: acc.nome, matricula: mat, docs: L.docs, exam: await oneDoc(L, p.runId, true) }, 200);
  }
  const exams = acc ? await studentExams(mat, true, true) : [];
  if (!acc) for (const run of runs) {               // no access row: only the linked documents
    const link = links.find((l) => l.run_id === run.run_id);
    const ex = link ? await buildExam(run, link.student_key) : null;
    if (ex) exams.push({ ...ex, published: !!run.published });
  }
  return json({ ok: true, nome: acc ? acc.nome : mat, matricula: mat, exams }, 200);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  let p: Record<string, any>;
  try { p = await req.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  if (!p || !["report", "doc", "staffList", "staffReport", "staffDoc", "staffNewCode"].includes(p.action)) return json({ error: "Unknown action" }, 400);

  try {
    if (p.action === "staffList" || p.action === "staffReport" || p.action === "staffDoc" ||
        p.action === "staffNewCode") return await staff(req, p);
    const mat = normMatricula(p.matricula), code = normCode(p.code);
    if (!mat || !code) return json({ error: "missing", message: "Informe a matrícula e o código." }, 400);
    const ip = clientIp(req);
    if (await failCount(`relat:ip:${ip}`) >= FAIL_MAX_IP) {
      return json({ error: "throttled", message: "Muitas tentativas. Aguarde 15 minutos e tente de novo." }, 429);
    }
    const acc = (await rows(`student_access?matricula=eq.${encodeURIComponent(mat)}&active=eq.true` +
      `&select=matricula,nome,code_salt,code_hash,iterations,preview`))[0];
    // same work for unknown matrículas, so timing never reveals which exist
    const h = await pbkdf2Hex(code, acc ? acc.code_salt : DUMMY_SALT, acc ? acc.iterations : 100000);
    if (!acc || !sameHex(h, acc.code_hash)) {
      await failHit(`relat:ip:${ip}`);
      return json({ error: "denied", message: "Matrícula ou código incorretos." }, 403);
    }

    // "doc": one more document for an already verified student (lazy tabs); not logged again
    if (p.action === "doc") {
      const L = await studentDocList(acc.matricula, !!acc.preview);
      const ex = await oneDoc(L, String(p.runId || ""));
      if (!ex || ex.runId !== p.runId) return json({ error: "not_found", message: "Documento não encontrado." }, 404);
      return json({ ok: true, exam: ex }, 200);
    }

    // access log (supabase/report_access.sql): matrícula + time only; test accounts
    // are not counted, and a failed write never blocks the student's correction
    // (awaited: the runtime may stop the worker once the response is sent)
    if (!acc.preview) {
      try {
        const r = await db(`report_access`, { method: "POST", headers: { Prefer: "return=minimal" },
                                              body: JSON.stringify({ matricula: acc.matricula }) });
        if (!r.ok) console.error("report_access", r.status);
      } catch (e) { console.error("report_access", e); }
    }

    // everything below is keyed on the VERIFIED matrícula only
    if (p.lazy) {                                     // list + the requested (or first) document
      const L = await studentDocList(acc.matricula, !!acc.preview);
      return json({ ok: true, nome: acc.nome, docs: L.docs, exam: await oneDoc(L, p.runId) }, 200);
    }
    const exams = await studentExams(acc.matricula, !!acc.preview);   // older pages: everything at once
    return json({ ok: true, nome: acc.nome, exams }, 200);
  } catch (e) {
    console.error(e);
    return json({ error: "server", message: "Erro no servidor. Tente de novo em instantes." }, 500);
  }
});
