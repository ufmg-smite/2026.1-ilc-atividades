// ============================================================
//  Supabase Edge Function: preparo
//  Backend of preparo.html — preparing a semester without Claude.
//  Phase 0: the class roster (from the official UFMG lists, parsed IN THE
//  BROWSER with pdf.js — only the extracted rows reach this function).
//
//  TEACHERS ONLY. Separate from `correction` on purpose: a bug while preparing
//  a semester must never break a correction in progress.
//
//  Phase 1: exams (model, scans, booklets, identities, release) — see preparo-provas.js.
//  Phase 3: "Gabaritos e relatórios" — per question: statement, gabarito (Markdown +
//  LaTeX), grading notes, competência of each barème criterion (the barème itself is
//  saved through the `correction` function's saveRubric), bonus, "para ir além"; the
//  semester's skills catalog (supabase/gabaritos.sql).
//
//  Deploy with "Verify JWT" OFF (it does its own Google-session auth, exactly
//  like `correction`). Run supabase/preparo.sql first.
//  SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are injected automatically.
// ============================================================

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SUPA_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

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

const enc = encodeURIComponent;
async function rows(path: string): Promise<any[]> {
  const res = await db(path);
  if (!res.ok) return [];
  return (await res.json().catch(() => [])) as any[];
}

// PostgREST caps a response at 1000 rows: page through bigger reads.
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

// ---------- staff auth (same model as `correction`) ----------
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

// ---------- rate limiting: only FAILED auth counts ----------
const MAX_FAILS = 8;
const WINDOW_SEC = 600;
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


// ---------- storage (private bucket shared with the quiz and correction pages) ----------
const BUCKET = "answers";
function storage(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${SUPA_URL}/storage/v1/${path}`, {
    ...init,
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, ...(init.headers || {}) },
  });
}
async function signPaths(paths: string[], expiresIn = 900): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (let i = 0; i < paths.length; i += 500) {
    const res = await storage(`object/sign/${BUCKET}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expiresIn, paths: paths.slice(i, i + 500) }),
    });
    if (!res.ok) continue;
    for (const x of await res.json()) {
      const u = x.signedURL || x.signedUrl;
      if (u) out[x.path] = `${SUPA_URL}/storage/v1${u}`;
    }
  }
  return out;
}
function b64(s: unknown): Uint8Array | null {
  if (typeof s !== "string") return null;
  try { return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); } catch { return null; }
}

// ---------- exams ----------
const RUN_RE = /^[a-z0-9-]{1,60}$/;
const KEY_RE = /^[0-9a-f]{16}-\d{1,4}$/;
const BOOKLET_RE = /^(m-)?[0-9a-f]{16}-\d{1,4}$/;
const QID_RE = /^[A-Za-z0-9_-]{1,20}$/;
const pagePath = (run: string, key: string) => `correcao/${run}/scans/${key}.webp`;
const headPath = (run: string, key: string) => `correcao/${run}/heads/${key}.webp`;
const titleCase = (s: string) => String(s || "").toLowerCase().replace(/(^|\s)(\p{L})/gu, (_m, a, b) => a + b.toUpperCase());

// The automatic grouping (computed in the browser) + the teacher's manual placements.
// booklet id = key of the page in the lowest position (stable when pages are added later).
function finalBooklets(layout: any) {
  const g = layout.grouping || { booklets: [], loose: [], blank: [] };
  const ov: Record<string, any> = layout.overrides || {};
  const N = layout.n_pages;
  const touched = new Set(Object.keys(ov));
  const booklets: any[] = [];
  const byId = new Map<string, any>();
  for (const b of g.booklets || []) {
    const poss = Object.keys(b.pages).map(Number).sort((x, y) => x - y);
    const id = b.pages[poss[0]];
    const nb = { id, pages: {} as Record<string, string>, flips: b.flips || {}, inferred: b.inferred || [],
                 extras: [] as any[] };
    for (const [pos, key] of Object.entries(b.pages)) if (!touched.has(key as string)) nb.pages[pos] = key as string;
    for (const key of b.extras || []) if (!touched.has(key)) nb.extras.push({ key, question: null });
    booklets.push(nb); byId.set(id, nb);
  }
  const loose: string[] = (g.loose || []).filter((k: string) => !touched.has(k));
  const blank: string[] = (g.blank || []).filter((k: string) => !touched.has(k));
  const discarded: string[] = [];
  for (const [key, o] of Object.entries(ov)) {
    if (o.as === "discard") { discarded.push(key); continue; }
    let b = byId.get(o.booklet);
    if (!b && String(o.booklet).startsWith("m-")) {
      b = { id: o.booklet, pages: {}, flips: {}, inferred: [], extras: [], manual: true };
      booklets.push(b); byId.set(o.booklet, b);
    }
    if (!b) { loose.push(key); continue; }
    if (o.as === "page") {
      const prev = b.pages[String(o.pos)];
      if (prev && prev !== key) loose.push(prev);
      b.pages[String(o.pos)] = key;
    } else if (o.as === "extra") b.extras.push({ key, question: o.question ?? null });
  }
  const out = booklets.filter((b) => Object.keys(b.pages).length || b.extras.length);
  for (const b of out) {
    b.missing = [];
    for (let k = 1; k <= N; k++) if (!b.pages[String(k)]) b.missing.push(k);
  }
  return { booklets: out, loose, blank, discarded };
}

async function getLayout(runId: string) {
  return (await rows(`exam_layouts?run_id=eq.${enc(runId)}&select=*`))[0] || null;
}
async function patchLayout(runId: string, body: any, who: string) {
  return db(`exam_layouts?run_id=eq.${enc(runId)}`, {
    method: "PATCH", headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ ...body, updated_at: new Date().toISOString(), updated_by: who }),
  });
}


// ---------- phase 3: gabaritos, skills ----------
// Exercises: [["02", [1, 2]], ["@ilc-atividade14", [3]]] — list id + exercise numbers.
function cleanEx(x: unknown): [string, number[]][] {
  if (!Array.isArray(x)) return [];
  const out: [string, number[]][] = [];
  for (const e of x.slice(0, 40)) {
    if (!Array.isArray(e) || e.length !== 2) continue;
    const l = String(e[0] || "").trim().slice(0, 60);
    if (!/^(@[a-z0-9-]{1,60}|[A-Za-z0-9]{1,8})$/.test(l) || !Array.isArray(e[1])) continue;
    const ns = [...new Set(e[1].map(Number).filter((n: number) => Number.isInteger(n) && n > 0 && n < 1000))].slice(0, 60);
    if (ns.length) out.push([l, ns as number[]]);
  }
  return out;
}
const SKILL_RE = /^[a-z0-9_-]{1,40}$/;
const ASSET_TYPES: Record<string, string> = { svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };
// The current decision of each answer (last accept/override not followed by a reopen).
async function currentDecisions(runId: string, qid: string) {
  const evs = await rowsAll(`correction_events?select=item_id,kind,score,criteria,justification,correction_items!inner(run_id,question_id)` +
    `&correction_items.run_id=eq.${enc(runId)}&correction_items.question_id=eq.${enc(qid)}` +
    `&kind=in.(accept,override,reopen)&order=created_at.asc`);
  const cur: Record<string, any> = {};
  for (const e of evs) { if (e.kind === "reopen") delete cur[e.item_id]; else cur[e.item_id] = e; }
  return cur;
}

// ---------- validation ----------
const SEMESTER_RE = /^\d{4}\/[12]$/;               // "2026/2", as printed on the lists
const MATR_RE = /^\d{6,12}$/;
const TURMA_RE = /^[A-Za-z0-9]{0,8}$/;
const STATUSES = new Set(["ativo", "cancelado", "trancado"]);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---------- attendance (Presença) ----------
const GRP_RE = /^[0-9a-z-]{1,60}$/;
const presPath = (sem: string, key: string) => `presenca/${sem.replace("/", "-")}/${key}.webp`;
const num = (v: unknown, d = 0) => { const x = Number(v); return Number.isFinite(x) ? x : d; };
function cleanGeom(g: any) {
  if (!g || typeof g !== "object") return null;
  const o: Record<string, unknown> = { flip: !!g.flip };
  for (const k of ["angle", "X0", "W", "sx", "ex", "top", "med", "iw", "ih"]) o[k] = num(g[k]);
  if (g.unreadable) o.unreadable = true;
  return o;
}
function cleanPresRows(list: unknown) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 80).map((r: any) => {
    const m = r && MATR_RE.test(String(r.m || "")) ? String(r.m) : null;
    const top = Array.isArray(r?.top) ? r.top.slice(0, 3)
      .filter((t: any) => Array.isArray(t) && MATR_RE.test(String(t[0])))
      .map((t: any) => [String(t[0]), Math.round(num(t[1]) * 1000) / 1000]) : [];
    return { y: num(r?.y), h: num(r?.h), y0: num(r?.y0), y1: num(r?.y1), dl: num(r?.dl),
             ic: num(r?.ic), cc: num(r?.cc), icw: num(r?.icw), ccw: num(r?.ccw),
             m, how: m ? (r.how === "prof" ? "prof" : "auto") : (r?.how === "x" ? "x" : null),
             raw: /^\d{0,12}$/.test(String(r?.raw || "")) ? String(r?.raw || "") : "", top };
  });
}
const clean = (s: unknown, max: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let p: Record<string, any>;
  try { p = await req.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  const action = p.action;

  const who = await authStaff(req);
  if (!who) {
    const ip = clientIp(req);
    if (await rateCount(`prep:${ip}`, WINDOW_SEC) >= MAX_FAILS) {
      return json({ error: "Muitas tentativas. Aguarde alguns minutos e tente de novo." }, 429);
    }
    await rateHit(`prep:${ip}`);
    return json({ error: "unauthenticated", message: "Faça login com a sua conta Google." }, 403);
  }
  if ("denied" in who) return json({ error: "sem_acesso", message: "Este e-mail não tem acesso." }, 403);
  if (who.role !== "teacher") return json({ error: "forbidden", message: "Página restrita a docentes." }, 403);

  try {
    if (action === "whoami") return json({ ok: true, email: who.email, role: who.role }, 200);

    // Semesters known from either table, newest first.
    if (action === "listSemesters") {
      const a = await rowsAll(`roster?select=semester&order=semester.desc`);
      const set = new Set<string>(a.map((r) => r.semester));
      return json({ ok: true, semesters: [...set].sort().reverse() }, 200);
    }

    if (action === "getSemester") {
      const sem = String(p.semester || "");
      if (!SEMESTER_RE.test(sem)) return json({ error: "Semestre inválido (ex.: 2026/2)" }, 400);
      const roster = await rowsAll(
        `roster?semester=eq.${enc(sem)}&select=matricula,nome,turma,email,status,obs,source,updated_at,updated_by` +
        `&order=turma,nome`,
      );
      return json({ ok: true, roster }, 200);
    }

    // Who sent each activity, and when: one row per student x activity x day (Brasília),
    // with the first and last send time of that day. Everything needed to date the
    // attendance lists outside the platform (exam takers are in the grades CSV).
    if (action === "submissionsTable") {
      const [quizzes, emails, access] = await Promise.all([
        rows(`quizzes?select=id,title,opened_at&order=id`),
        rowsAll(`student_emails?select=email,matricula&order=email`),
        rowsAll(`student_access?preview=eq.false&select=matricula,nome&order=matricula`),
      ]);
      const emailMat = new Map(emails.map((e: any) => [String(e.email).toLowerCase().trim(), e.matricula]));
      const nomeOf = new Map(access.map((a: any) => [a.matricula, a.nome]));
      const stamp = new Intl.DateTimeFormat("sv-SE", {
        timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
      });
      const out: any[] = [];
      await Promise.all(quizzes.map(async (q: any) => {
        const subs = await rowsAll(
          `submissions?quiz_id=eq.${enc(q.id)}&select=student_name,student_email,created_at&order=created_at,id`,
        );
        const agg = new Map<string, any>();
        for (const r of subs) {
          const email = String(r.student_email || "").toLowerCase().trim();
          const ts = stamp.format(new Date(r.created_at));          // "2026-08-17 19:05:03"
          const day = ts.slice(0, 10), time = ts.slice(11);
          const k = `${email || "nome:" + (r.student_name || "")}|${day}`;
          let a = agg.get(k);
          if (!a) {
            const matricula = emailMat.get(email) || "";
            agg.set(k, a = { quiz: q.id, matricula, nome: nomeOf.get(matricula) || r.student_name || "",
                             email, day, first: time, last: time, n: 0 });
          }
          a.last = time; a.n++;
        }
        out.push(...agg.values());
      }));
      out.sort((a, b) => a.quiz.localeCompare(b.quiz) || a.day.localeCompare(b.day) ||
                         a.nome.localeCompare(b.nome, "pt-BR"));
      return json({ ok: true, rows: out,
        quizzes: quizzes.map((q: any) => ({ id: q.id, title: q.title, openedAt: q.opened_at })) }, 200);
    }

    // Upsert the rows read from one or more official lists. Never deletes: a
    // student missing from a newer list keeps their row (the page flags it).
    // E-mails already typed are kept (the lists do not carry e-mails).
    if (action === "saveRoster") {
      const sem = String(p.semester || "");
      if (!SEMESTER_RE.test(sem)) return json({ error: "Semestre inválido (ex.: 2026/2)" }, 400);
      const list = Array.isArray(p.rows) ? p.rows : [];
      if (!list.length || list.length > 2000) return json({ error: "Lista vazia ou grande demais" }, 400);
      const seen = new Set<string>();
      const body: any[] = [];
      for (const r of list) {
        const matricula = String(r.matricula || "").replace(/\D/g, "");
        const nome = clean(r.nome, 200);
        const turma = clean(r.turma, 8).toUpperCase();
        const status = STATUSES.has(r.status) ? r.status : "ativo";
        if (!MATR_RE.test(matricula)) return json({ error: `Matrícula inválida: ${matricula || "(vazia)"}` }, 400);
        if (!nome) return json({ error: `Nome vazio (matrícula ${matricula})` }, 400);
        if (!TURMA_RE.test(turma)) return json({ error: `Turma inválida (matrícula ${matricula})` }, 400);
        if (seen.has(matricula)) return json({ error: `Matrícula repetida: ${matricula}` }, 400);
        seen.add(matricula);
        body.push({
          semester: sem, matricula, nome, turma, status, obs: clean(r.obs, 80),
          source: clean(r.source, 200), updated_at: new Date().toISOString(), updated_by: who.email,
        });
      }
      // merge-duplicates only touches the columns sent -> `email` is preserved.
      const res = await db(`roster?on_conflict=semester,matricula`, {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(body),
      });
      if (!res.ok) return json({ error: "Falha ao salvar", detail: (await res.text()).slice(0, 200) }, 500);
      return json({ ok: true, saved: body.length }, 200);
    }

    // One field of one student: e-mail (or empty to clear), status, turma.
    if (action === "setRosterField") {
      const sem = String(p.semester || "");
      const matricula = String(p.matricula || "");
      if (!SEMESTER_RE.test(sem) || !MATR_RE.test(matricula)) return json({ error: "Aluno inválido" }, 400);
      const patch: any = { updated_at: new Date().toISOString(), updated_by: who.email };
      if (p.email !== undefined) {
        const e = clean(p.email, 200).toLowerCase();
        if (e && !EMAIL_RE.test(e)) return json({ error: "E-mail inválido" }, 400);
        patch.email = e || null;
      }
      if (p.status !== undefined) {
        if (!STATUSES.has(p.status)) return json({ error: "Situação inválida" }, 400);
        patch.status = p.status;
      }
      if (p.turma !== undefined) {
        const t = clean(p.turma, 8).toUpperCase();
        if (!TURMA_RE.test(t)) return json({ error: "Turma inválida" }, 400);
        patch.turma = t;
      }
      const res = await db(
        `roster?semester=eq.${enc(sem)}&matricula=eq.${enc(matricula)}`,
        { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) },
      );
      if (!res.ok) return json({ error: "Falha ao salvar", detail: (await res.text()).slice(0, 200) }, 500);
      const out = await res.json().catch(() => []);
      if (!out.length) return json({ error: "Aluno não encontrado" }, 404);
      return json({ ok: true, row: out[0] }, 200);
    }

    // E-mails from a CSV (matricula,email). Only students already in the roster;
    // unknown matrículas are reported back, never created.
    if (action === "importEmails") {
      const sem = String(p.semester || "");
      if (!SEMESTER_RE.test(sem)) return json({ error: "Semestre inválido" }, 400);
      const list = Array.isArray(p.rows) ? p.rows.slice(0, 2000) : [];
      const known = new Set((await rowsAll(`roster?semester=eq.${enc(sem)}&select=matricula`)).map((r) => r.matricula));
      let updated = 0;
      const unknown: string[] = [], invalid: string[] = [];
      for (const r of list) {
        const matricula = String(r.matricula || "").replace(/\D/g, "");
        const email = clean(r.email, 200).toLowerCase();
        if (!known.has(matricula)) { unknown.push(matricula); continue; }
        if (!EMAIL_RE.test(email)) { invalid.push(matricula); continue; }
        const res = await db(`roster?semester=eq.${enc(sem)}&matricula=eq.${enc(matricula)}`, {
          method: "PATCH", headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ email, updated_at: new Date().toISOString(), updated_by: who.email }),
        });
        if (res.ok) updated++;
      }
      return json({ ok: true, updated, unknown, invalid }, 200);
    }


    // ================= exams (phase 1) =================
    if (action === "listExams") {
      const ls = await rows(`exam_layouts?select=run_id,semester,n_pages,released_at,updated_at&order=updated_at.desc`);
      const runs = ls.length ? await rows(
        `correction_runs?id=in.(${ls.map((l) => `"${l.run_id}"`).join(",")})&select=id,title,available,created_at`) : [];
      const t = new Map(runs.map((r: any) => [r.id, r]));
      return json({ ok: true, exams: ls.map((l: any) => ({ ...l, title: t.get(l.run_id)?.title || l.run_id,
        available: t.get(l.run_id)?.available !== false })) }, 200);
    }

    if (action === "saveExam") {
      const runId = String(p.runId || "");
      if (!RUN_RE.test(runId)) return json({ error: "ID inválido (letras minúsculas, números e hífens)" }, 400);
      const title = clean(p.title, 200);
      if (!title) return json({ error: "Título obrigatório" }, 400);
      const nPages = Number(p.nPages);
      if (!Number.isInteger(nPages) || nPages < 1 || nPages > 40) return json({ error: "Número de páginas inválido" }, 400);
      const pageMap = Array.isArray(p.pageMap) ? p.pageMap.map((q: any) => (q ? String(q) : null)) : [];
      if (pageMap.length !== nPages || pageMap.some((q: any) => q !== null && !QID_RE.test(q))) {
        return json({ error: "Mapa página → questão inválido" }, 400);
      }
      const qs = Array.isArray(p.questions) ? p.questions : [];
      const used = [...new Set(pageMap.filter(Boolean))];
      if (!used.length) return json({ error: "Nenhuma página a corrigir" }, 400);
      const prompts = new Map<string, string>(qs.map((q: any) => [String(q.id), clean(q.prompt, 500)]));
      const existing = (await rows(`correction_runs?id=eq.${enc(runId)}&select=*`))[0];
      const layout = await getLayout(runId);
      if (existing && !layout) return json({ error: "Esse ID já é usado por outra correção." }, 409);
      if (layout?.released_at && JSON.stringify(layout.page_map) !== JSON.stringify(pageMap)) {
        return json({ error: "Prova já disponibilizada: o mapa de páginas não pode mudar." }, 409);
      }
      const regions = p.regions && typeof p.regions === "object" ? p.regions : null;
      const eligible = Array.isArray(p.eligible) && p.eligible.length
        ? [...new Set(p.eligible.map((m: any) => String(m).replace(/\D/g, "")).filter((m: string) => MATR_RE.test(m)))] : null;
      if (!existing) {
        const r = await db(`correction_runs`, { method: "POST", headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ id: runId, title, source: null, created_by: who.email, available: false }) });
        if (!r.ok) return json({ error: "Falha ao criar a correção", detail: (await r.text()).slice(0, 200) }, 500);
      } else {
        await db(`correction_runs?id=eq.${enc(runId)}`, { method: "PATCH", headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ title }) });
      }
      const qrows = (used as string[]).map((q, i) => ({ run_id: runId, question_id: q, position: i,
        prompt: prompts.get(q) || `${q} — p. ${pageMap.map((x: any, k: number) => x === q ? k + 1 : null).filter(Boolean).join(", ")}` }));
      const rq = await db(`correction_questions?on_conflict=run_id,question_id`, {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(qrows) });
      if (!rq.ok) return json({ error: "Falha ao salvar as questões", detail: (await rq.text()).slice(0, 200) }, 500);
      const body = { run_id: runId, semester: SEMESTER_RE.test(String(p.semester || "")) ? p.semester : "",
        n_pages: nPages, page_map: pageMap, regions, boxes: Math.max(0, Number(p.boxes) || 0), eligible,
        shadow: p.shadow !== false, updated_at: new Date().toISOString(), updated_by: who.email };
      const rl = await db(`exam_layouts?on_conflict=run_id`, {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(body) });
      if (!rl.ok) return json({ error: "Falha ao salvar a prova", detail: (await rl.text()).slice(0, 200) }, 500);
      // shadow mode toggled: undecided identities follow it (human decisions are kept)
      if (layout && layout.shadow !== body.shadow) {
        const und = await rowsAll(`exam_identity?run_id=eq.${enc(runId)}&status=neq.confirmed&select=booklet_id,matricula,proposal&order=booklet_id`);
        for (const x of und) {
          const st = x.matricula && x.proposal && !x.proposal.ambiguous && !body.shadow ? "auto" : "pending";
          await db(`exam_identity?run_id=eq.${enc(runId)}&booklet_id=eq.${enc(x.booklet_id)}`, {
            method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: st }) });
        }
      }
      return json({ ok: true }, 200);
    }

    // Files go through here (service key), at deterministic paths; re-sending overwrites.
    if (action === "uploadFile") {
      const runId = String(p.runId || ""), kind = String(p.kind || ""), key = String(p.key || "");
      if (!RUN_RE.test(runId) || !(await getLayout(runId))) return json({ error: "Prova não encontrada" }, 404);
      const bytes = b64(p.dataBase64);
      if (!bytes) return json({ error: "Arquivo inválido" }, 400);
      let path = "", type = "image/webp";
      if (kind === "model") {
        if (bytes.length > 15_000_000) return json({ error: "PDF muito grande (máx. 15 MB)" }, 413);
        path = `correcao/${runId}/modelo.pdf`; type = "application/pdf";
      } else if (kind === "page" || kind === "head") {
        if (!KEY_RE.test(key)) return json({ error: "Página inválida" }, 400);
        if (bytes.length > 1_500_000) return json({ error: "Imagem muito grande" }, 413);
        path = kind === "page" ? pagePath(runId, key) : headPath(runId, key);
      } else return json({ error: "Tipo inválido" }, 400);
      const up = await storage(`object/${BUCKET}/${path}`, {
        method: "POST", headers: { "Content-Type": type, "x-upsert": "true" }, body: bytes });
      if (!up.ok) return json({ error: "Falha ao enviar", detail: (await up.text()).slice(0, 200) }, 500);
      if (kind === "model") await patchLayout(runId, { model_path: path }, who.email);
      return json({ ok: true, path }, 200);
    }

    if (action === "saveScanPages") {
      const runId = String(p.runId || "");
      if (!RUN_RE.test(runId) || !(await getLayout(runId))) return json({ error: "Prova não encontrada" }, 404);
      const list = Array.isArray(p.pages) ? p.pages : [];
      if (!list.length || list.length > 100) return json({ error: "Lote inválido" }, 400);
      const body = [];
      for (const x of list) {
        const key = String(x.key || "");
        if (!KEY_RE.test(key)) return json({ error: "Página inválida" }, 400);
        body.push({ run_id: runId, key, file_name: clean(x.file_name, 200), page_no: Number(x.page_no) || 0,
          seq: Number(x.seq) || 0, scores: Array.isArray(x.scores) ? x.scores : null, ink: Number(x.ink) || 0,
          rotated: !!x.rotated, image_path: x.image ? pagePath(runId, key) : null,
          head_path: x.head ? headPath(runId, key) : null, digits: Array.isArray(x.digits) ? x.digits : null });
      }
      const r = await db(`scan_pages?on_conflict=run_id,key`, {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(body) });
      if (!r.ok) return json({ error: "Falha ao salvar", detail: (await r.text()).slice(0, 200) }, 500);
      return json({ ok: true, saved: body.length }, 200);
    }

    // The stored image was turned 180° by the page (after a re-upload of the same path).
    if (action === "setRotated") {
      const runId = String(p.runId || ""), key = String(p.key || "");
      if (!RUN_RE.test(runId) || !KEY_RE.test(key)) return json({ error: "Página inválida" }, 400);
      const r = await db(`scan_pages?run_id=eq.${enc(runId)}&key=eq.${enc(key)}`, {
        method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ rotated: !!p.rotated }) });
      if (!r.ok) return json({ error: "Falha ao salvar" }, 500);
      return json({ ok: true }, 200);
    }

    if (action === "getExam") {
      const runId = String(p.runId || "");
      const layout = RUN_RE.test(runId) ? await getLayout(runId) : null;
      if (!layout) return json({ error: "Prova não encontrada" }, 404);
      const [run, qs, pages, ids, crit] = await Promise.all([
        rows(`correction_runs?id=eq.${enc(runId)}&select=*`),
        rows(`correction_questions?run_id=eq.${enc(runId)}&select=question_id,prompt,position&order=position`),
        rowsAll(`scan_pages?run_id=eq.${enc(runId)}&select=key,file_name,page_no,seq,scores,ink,rotated,image_path,head_path,digits&order=seq,key`),
        rowsAll(`exam_identity?run_id=eq.${enc(runId)}&select=*&order=booklet_id`),
        rows(`correction_criteria?run_id=eq.${enc(runId)}&active=eq.true&select=question_id`),
      ]);
      const roster = layout.semester
        ? await rowsAll(`roster?semester=eq.${enc(layout.semester)}&select=matricula,nome,turma,status,email&order=nome`) : [];
      const model = layout.model_path ? (await signPaths([layout.model_path], 3600))[layout.model_path] || null : null;
      return json({ ok: true, layout, run: run[0] || null, questions: qs, pages, identities: ids, roster, modelUrl: model,
        final: finalBooklets(layout), rubricQuestions: [...new Set(crit.map((c: any) => c.question_id))] }, 200);
    }

    if (action === "signPaths") {
      const runId = String(p.runId || "");
      const paths = (Array.isArray(p.paths) ? p.paths : []).map(String)
        .filter((x: string) => x.startsWith(`correcao/${runId}/`)).slice(0, 1000);
      if (!RUN_RE.test(runId)) return json({ error: "Prova inválida" }, 400);
      return json({ ok: true, urls: await signPaths(paths) }, 200);
    }

    // The automatic grouping + identity proposals, recomputed in the browser after each
    // upload. Human decisions (status confirmed) are never overwritten.
    if (action === "saveGrouping") {
      const runId = String(p.runId || "");
      const layout = RUN_RE.test(runId) ? await getLayout(runId) : null;
      if (!layout) return json({ error: "Prova não encontrada" }, 404);
      const g = p.grouping || {};
      if (!Array.isArray(g.booklets) || g.booklets.length > 3000) return json({ error: "Agrupamento inválido" }, 400);
      const grouping = { booklets: g.booklets, loose: g.loose || [], blank: g.blank || [], at: new Date().toISOString() };
      const r = await patchLayout(runId, { grouping }, who.email);
      if (!r.ok) return json({ error: "Falha ao salvar", detail: (await r.text()).slice(0, 200) }, 500);
      const props: Record<string, any> = p.proposals || {};
      const cur = new Map((await rowsAll(`exam_identity?run_id=eq.${enc(runId)}&select=booklet_id,status&order=booklet_id`))
        .map((x: any) => [x.booklet_id, x.status]));
      const body: any[] = [];
      for (const b of finalBooklets({ ...layout, grouping }).booklets) {
        const pr = props[b.id] || null;
        if (cur.get(b.id) === "confirmed") {
          if (pr) await db(`exam_identity?run_id=eq.${enc(runId)}&booklet_id=eq.${enc(b.id)}`, {
            method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ proposal: pr }) });
          continue;
        }
        const mat = pr && MATR_RE.test(String(pr.matricula || "")) ? pr.matricula : null;
        body.push({ run_id: runId, booklet_id: b.id, matricula: mat, proposal: pr,
          status: mat && !pr.ambiguous && !layout.shadow ? "auto" : "pending" });
      }
      for (let i = 0; i < body.length; i += 500) {
        const ri = await db(`exam_identity?on_conflict=run_id,booklet_id`, {
          method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
          body: JSON.stringify(body.slice(i, i + 500)) });
        if (!ri.ok) return json({ error: "Falha ao salvar identidades", detail: (await ri.text()).slice(0, 200) }, 500);
      }
      return json({ ok: true, final: finalBooklets({ ...layout, grouping }) }, 200);
    }

    // A manual placement of one scanned page (before the release).
    if (action === "setOverride") {
      const runId = String(p.runId || ""), key = String(p.key || "");
      const layout = RUN_RE.test(runId) ? await getLayout(runId) : null;
      if (!layout) return json({ error: "Prova não encontrada" }, 404);
      if (layout.released_at) return json({ error: "Prova já disponibilizada: troque páginas na correção." }, 409);
      if (!KEY_RE.test(key)) return json({ error: "Página inválida" }, 400);
      const ov = { ...(layout.overrides || {}) };
      const o = p.override;
      if (o === null) delete ov[key];
      else if (o?.as === "discard") ov[key] = { as: "discard" };
      else if (o?.as === "page" && BOOKLET_RE.test(String(o.booklet)) && Number.isInteger(o.pos) && o.pos >= 1 && o.pos <= layout.n_pages) {
        ov[key] = { as: "page", booklet: o.booklet, pos: o.pos };
      } else if (o?.as === "extra" && BOOKLET_RE.test(String(o.booklet)) && (o.question === null || QID_RE.test(String(o.question)))) {
        ov[key] = { as: "extra", booklet: o.booklet, question: o.question };
      } else return json({ error: "Posição inválida" }, 400);
      const r = await patchLayout(runId, { overrides: ov }, who.email);
      if (!r.ok) return json({ error: "Falha ao salvar", detail: (await r.text()).slice(0, 200) }, 500);
      return json({ ok: true, final: finalBooklets({ ...layout, overrides: ov }) }, 200);
    }

    // A person decides who a booklet belongs to (null = undo). After the release the
    // booklet's answers move with it (grades follow the booklet).
    if (action === "setIdentity") {
      const runId = String(p.runId || ""), bid = String(p.bookletId || "");
      const layout = RUN_RE.test(runId) ? await getLayout(runId) : null;
      if (!layout) return json({ error: "Prova não encontrada" }, 404);
      if (!BOOKLET_RE.test(bid)) return json({ error: "Caderno inválido" }, 400);
      const mat = p.matricula === null ? null : String(p.matricula || "");
      let st: any = null;
      if (mat !== null) {
        st = (await rows(`roster?semester=eq.${enc(layout.semester)}&matricula=eq.${enc(mat)}&select=matricula,nome,email`))[0];
        if (!st) return json({ error: "Matrícula fora da turma do semestre" }, 400);
      }
      const cur = (await rows(`exam_identity?run_id=eq.${enc(runId)}&booklet_id=eq.${enc(bid)}&select=*`))[0];
      const old = cur?.matricula || null;
      if (layout.released_at && mat && mat !== old) {
        const taken = await rows(`correction_items?run_id=eq.${enc(runId)}&student_key=eq.${enc(mat)}&select=id&limit=1`);
        if (taken.length) return json({ error: "Esse aluno já tem outro caderno nesta prova." }, 409);
      }
      const r = await db(`exam_identity?on_conflict=run_id,booklet_id`, {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({ run_id: runId, booklet_id: bid, matricula: mat, status: mat ? "confirmed" : "pending",
          decided_by: who.email, decided_at: new Date().toISOString() }) });
      if (!r.ok) return json({ error: "Falha ao salvar", detail: (await r.text()).slice(0, 200) }, 500);
      if (old !== mat) {
        await db(`exam_identity_log`, { method: "POST", headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ run_id: runId, booklet_id: bid, old_matricula: old, new_matricula: mat, by_email: who.email }) });
      }
      if (layout.released_at && old && mat && old !== mat) {
        const email = st.email || (await rows(`student_emails?matricula=eq.${enc(mat)}&select=email&limit=1`))[0]?.email || "";
        await db(`correction_items?run_id=eq.${enc(runId)}&student_key=eq.${enc(old)}`, {
          method: "PATCH", headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ student_key: mat, student_name: titleCase(st.nome), student_email: email }) });
        await db(`report_students?run_id=eq.${enc(runId)}&matricula=eq.${enc(old)}`, {
          method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ matricula: mat, student_key: mat }) });
      }
      return json({ ok: true }, 200);
    }

    // "Disponibilizar na correção": checks, then one item per (booklet, question) with its
    // page images, the matrícula links for the reports, and the run becomes visible.
    if (action === "release") {
      const runId = String(p.runId || "");
      const layout = RUN_RE.test(runId) ? await getLayout(runId) : null;
      if (!layout) return json({ error: "Prova não encontrada" }, 404);
      const fin = finalBooklets(layout);
      const [pages, ids, crit] = await Promise.all([
        rowsAll(`scan_pages?run_id=eq.${enc(runId)}&select=key,image_path&order=key`),
        rowsAll(`exam_identity?run_id=eq.${enc(runId)}&select=booklet_id,matricula,status&order=booklet_id`),
        rows(`correction_criteria?run_id=eq.${enc(runId)}&active=eq.true&select=question_id`),
      ]);
      const img = new Map(pages.map((x: any) => [x.key, x.image_path]));
      const idOf = new Map(ids.map((x: any) => [x.booklet_id, x]));
      const roster = new Map((await rowsAll(`roster?semester=eq.${enc(layout.semester)}&select=matricula,nome,email&order=matricula`))
        .map((r: any) => [r.matricula, r]));
      const questions = [...new Set((layout.page_map as any[]).filter(Boolean))] as string[];
      const withRubric = new Set(crit.map((c: any) => c.question_id));
      const problems: string[] = [];
      if (!fin.booklets.length) problems.push("nenhum caderno");
      if (fin.loose.length) problems.push(`${fin.loose.length} folha(s) solta(s) sem caderno`);
      const seen = new Map<string, string>();
      for (const b of fin.booklets) {
        const id = idOf.get(b.id);
        if (!id?.matricula || !(id.status === "confirmed" || (id.status === "auto" && !layout.shadow))) {
          problems.push("identidade a confirmar"); continue;
        }
        if (seen.has(id.matricula)) problems.push(`aluno ${id.matricula} em dois cadernos`);
        seen.set(id.matricula, b.id);
        if (b.extras.some((e: any) => !e.question)) problems.push("folha extra sem questão");
        for (const k of [...Object.values(b.pages), ...b.extras.map((e: any) => e.key)]) {
          if (!img.get(k as string)) problems.push("página ainda não enviada");
        }
      }
      for (const q of questions) if (!withRubric.has(q)) problems.push(`questão ${q} sem barema`);
      const uniq = [...new Set(problems)];
      if (uniq.length) return json({ error: "Ainda não dá para disponibilizar", problems: uniq }, 409);

      const emails = new Map<string, string>();
      for (const e of await rowsAll(`student_emails?select=email,matricula&order=email`)) if (!emails.has(e.matricula)) emails.set(e.matricula, e.email);
      const items: any[] = [], links: any[] = [];
      for (const b of fin.booklets) {
        const mat = idOf.get(b.id).matricula, st = roster.get(mat) || { nome: mat, email: "" };
        links.push({ run_id: runId, matricula: mat, student_key: mat });
        for (const q of questions) {
          const keys: string[] = [];
          (layout.page_map as any[]).forEach((x, i) => { if (x === q && b.pages[String(i + 1)]) keys.push(b.pages[String(i + 1)]); });
          for (const e of b.extras) if (e.question === q) keys.push(e.key);
          items.push({ run_id: runId, question_id: q, student_key: mat, student_name: titleCase(st.nome),
            student_email: (st.email || emails.get(mat) || "").toLowerCase(), image_paths: keys.map((k) => img.get(k)) });
        }
      }
      // typed_answer / transcription are left out: new items get the defaults, existing
      // ones (a second release after late scans) keep their transcription.
      for (let i = 0; i < items.length; i += 300) {
        const r = await db(`correction_items?on_conflict=run_id,question_id,student_key`, {
          method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
          body: JSON.stringify(items.slice(i, i + 300)) });
        if (!r.ok) return json({ error: "Falha ao criar os itens", detail: (await r.text()).slice(0, 200) }, 500);
      }
      const rl = await db(`report_students?on_conflict=run_id,matricula`, {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(links) });
      if (!rl.ok) return json({ error: "Falha ao vincular as matrículas", detail: (await rl.text()).slice(0, 200) }, 500);
      await db(`correction_runs?id=eq.${enc(runId)}`, { method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ available: true }) });
      await patchLayout(runId, { released_at: new Date().toISOString(), released_by: who.email }, who.email);
      return json({ ok: true, items: items.length, booklets: fin.booklets.length }, 200);
    }


    // =================== phase 3: gabaritos e relatórios ===================
    // Every correction (exams and activities) with how far its report is prepared.
    if (action === "gabRuns") {
      const [runs, qs, crit, rq, rr] = await Promise.all([
        rowsAll(`correction_runs?select=id,title,source,archived,available,created_at&order=created_at.desc`),
        rowsAll(`correction_questions?select=run_id,question_id&order=run_id`),
        rowsAll(`correction_criteria?active=eq.true&select=run_id,question_id&order=run_id`),
        rowsAll(`report_questions?select=run_id,question_id,gabarito_html,feedback&order=run_id`),
        rowsAll(`report_runs?select=run_id,published,nota_base,grade_rounding&order=run_id`),
      ]);
      const by = (list: any[]) => { const m: Record<string, Set<string>> = {}; for (const r of list) (m[r.run_id] ??= new Set()).add(r.question_id); return m; };
      const Q = by(qs), C = by(crit);
      const G: Record<string, number> = {}, S: Record<string, number> = {};
      for (const r of rq) {
        if (String(r.gabarito_html || "").trim()) G[r.run_id] = (G[r.run_id] || 0) + 1;
        if (r.feedback && Array.isArray(r.feedback.skills) && r.feedback.skills.length) S[r.run_id] = (S[r.run_id] || 0) + 1;
      }
      const R: Record<string, any> = {}; for (const r of rr) R[r.run_id] = r;
      return json({ ok: true, runs: runs.map((r: any) => ({
        id: r.id, title: r.title, kind: r.source ? "atividade" : "prova", archived: !!r.archived,
        available: r.available !== false, created_at: r.created_at,
        questions: Q[r.id]?.size || 0, withBareme: C[r.id]?.size || 0, withGabarito: G[r.id] || 0, withSkills: S[r.id] || 0,
        published: R[r.id] ? !!R[r.id].published : null,
      })) }, 200);
    }

    // One correction, every question: statement, grading notes, barème, report row.
    if (action === "gabRun") {
      const runId = String(p.runId || "");
      const run = RUN_RE.test(runId) ? (await rows(`correction_runs?id=eq.${enc(runId)}&select=id,title,source`))[0] : null;
      if (!run) return json({ error: "Correção não encontrada" }, 404);
      const [qs, crit, rq, rr, items] = await Promise.all([
        rows(`correction_questions?run_id=eq.${enc(runId)}&select=question_id,position,prompt,reference,guidance&order=position`),
        rowsAll(`correction_criteria?run_id=eq.${enc(runId)}&active=eq.true&select=question_id,key,label,detail,points,position&order=question_id,position`),
        rows(`report_questions?run_id=eq.${enc(runId)}&select=*`),
        rows(`report_runs?run_id=eq.${enc(runId)}&select=*`),
        rowsAll(`correction_items?run_id=eq.${enc(runId)}&select=question_id&order=question_id`),
      ]);
      const nItems: Record<string, number> = {};
      for (const it of items) nItems[it.question_id] = (nItems[it.question_id] || 0) + 1;
      const R: Record<string, any> = {}; for (const r of rq) R[r.question_id] = r;
      return json({ ok: true, run: { id: run.id, title: run.title, kind: run.source ? "atividade" : "prova" },
        report: rr[0] ? { title: rr[0].title, notaBase: Number(rr[0].nota_base), published: !!rr[0].published,
                          rounding: rr[0].grade_rounding || "round" } : null,
        questions: qs.map((q: any) => ({
          id: q.question_id, position: q.position, prompt: q.prompt || "", reference: q.reference || "", guidance: q.guidance || "",
          answers: nItems[q.question_id] || 0,
          criteria: crit.filter((c: any) => c.question_id === q.question_id)
            .map((c: any) => ({ key: c.key, label: c.label, detail: c.detail || "", points: Number(c.points) || 0 })),
          report: R[q.question_id] ? { numero: R[q.question_id].numero, titulo: R[q.question_id].titulo,
            gabarito: R[q.question_id].gabarito_html || "", feedback: R[q.question_id].feedback || null } : null,
        })) }, 200);
    }

    // Graded answers of one question, anonymous: the "Atenção" helper (least met criterion +
    // the graders' comments) and the barème effect preview. No names, no images.
    if (action === "gabStats") {
      const runId = String(p.runId || ""), qid = String(p.questionId || "");
      if (!RUN_RE.test(runId) || !QID_RE.test(qid)) return json({ error: "Questão inválida" }, 400);
      const [cur, items, props] = await Promise.all([
        currentDecisions(runId, qid),
        rowsAll(`correction_items?run_id=eq.${enc(runId)}&question_id=eq.${enc(qid)}&select=id&order=id`),
        rowsAll(`correction_proposals?select=item_id,criteria,correction_items!inner(run_id,question_id)` +
                `&correction_items.run_id=eq.${enc(runId)}&correction_items.question_id=eq.${enc(qid)}&order=created_at.asc`),
      ]);
      const prop: Record<string, any> = {}; for (const r of props) prop[r.item_id] = r.criteria;
      return json({ ok: true, items: items.map((it: any) => {
        const d = cur[it.id];
        return { dec: d ? { score: Number(d.score), criteria: d.criteria || {}, comment: String(d.justification || "").slice(0, 600) } : null,
                 prop: prop[it.id] || null };
      }) }, 200);
    }

    // Save one question's report side (+ statement/notes). The skills table is rebuilt from
    // the semester catalog: a COPY goes into report_questions.feedback.
    if (action === "gabSave") {
      const runId = String(p.runId || ""), qid = String(p.questionId || ""), sem = String(p.semester || "");
      const run = RUN_RE.test(runId) ? (await rows(`correction_runs?id=eq.${enc(runId)}&select=id,source`))[0] : null;
      if (!run || !QID_RE.test(qid)) return json({ error: "Questão inválida" }, 400);
      const titulo = clean(p.titulo, 200);
      const numero = Number(p.numero);
      if (!titulo) return json({ error: "Título obrigatório" }, 400);
      if (!Number.isInteger(numero) || numero < 0 || numero > 999) return json({ error: "Número inválido" }, 400);
      const gab = String(p.gabarito ?? "");
      if (gab.length > 60000) return json({ error: "Gabarito muito longo" }, 400);
      const q = (await rows(`correction_questions?run_id=eq.${enc(runId)}&question_id=eq.${enc(qid)}&select=question_id,position`))[0];
      if (!q) return json({ error: "Questão não encontrada" }, 404);
      const qPatch: any = { guidance: String(p.guidance ?? "").slice(0, 8000), reference: String(p.reference ?? "").slice(0, 20000) };
      if (!run.source) qPatch.prompt = String(p.enunciado ?? "").slice(0, 20000);   // activities: the quiz owns the statement
      const u1 = await db(`correction_questions?run_id=eq.${enc(runId)}&question_id=eq.${enc(qid)}`, {
        method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(qPatch) });
      if (!u1.ok) return json({ error: "Falha ao salvar o enunciado", detail: (await u1.text()).slice(0, 200) }, 500);

      // competência of each active criterion: skill id | "redacao" | ""
      const crit = await rows(`correction_criteria?run_id=eq.${enc(runId)}&question_id=eq.${enc(qid)}&active=eq.true&select=key,position&order=position`);
      const choice: Record<string, string> = p.critSkills && typeof p.critSkills === "object" ? p.critSkills : {};
      const old = ((await rows(`report_questions?run_id=eq.${enc(runId)}&question_id=eq.${enc(qid)}&select=feedback`))[0] || {}).feedback || {};
      const cat: Record<string, any> = {};
      if (SEMESTER_RE.test(sem)) for (const k of await rows(`skills?semester=eq.${enc(sem)}&select=id,nome,ex`)) cat[k.id] = k;
      const oldSk: Record<string, any> = {}; for (const k of (old.skills || [])) oldSk[k.id] = k;
      const skills: any[] = [], clareza: string[] = [];
      for (const c of crit) {
        const v = String(choice[c.key] || "");
        if (v === "redacao") { clareza.push(c.key); continue; }
        if (!v) continue;
        const src = cat[v] || oldSk[v];
        if (!src) return json({ error: `Competência desconhecida: ${v}` }, 400);
        let sk = skills.find((x) => x.id === v);
        if (!sk) { sk = { id: v, nome: src.nome, crit: [], ex: cleanEx(src.ex) }; skills.push(sk); }
        sk.crit.push(c.key);
      }
      const feedback: any = { skills, clareza };
      const alem = cleanEx(p.alem);
      if (alem.length) feedback.alem = alem;
      if (p.bonus === true) feedback.bonus = true;
      const u2 = await db(`report_questions?on_conflict=run_id,question_id`, {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({ run_id: runId, question_id: qid, numero, titulo, gabarito_html: gab.trim() ? gab : null,
                               feedback, updated_at: new Date().toISOString(), updated_by: who.email }) });
      if (!u2.ok) return json({ error: "Falha ao salvar o gabarito", detail: (await u2.text()).slice(0, 200) }, 500);
      return json({ ok: true, feedback }, 200);
    }

    // Images of the gabaritos (trees, circuits): relatorios/<run>/<name>, referenced as
    // {{asset:relatorios/<run>/<name>}} — the report signs them for the student.
    if (action === "gabAsset") {
      const runId = String(p.runId || "");
      if (!RUN_RE.test(runId)) return json({ error: "Correção inválida" }, 400);
      const m = String(p.name || "").toLowerCase().match(/^(.*?)\.([a-z]+)$/);
      const type = m ? ASSET_TYPES[m[2]] : undefined;
      if (!m || !type) return json({ error: "Use SVG, PNG, JPG ou WebP" }, 400);
      const base = m[1].normalize("NFD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "figura";
      const bytes = b64(p.dataBase64);
      if (!bytes || !bytes.length) return json({ error: "Arquivo inválido" }, 400);
      if (bytes.length > 2_000_000) return json({ error: "Imagem muito grande (máx. 2 MB)" }, 413);
      const path = `relatorios/${runId}/${base}.${m[2] === "jpeg" ? "jpg" : m[2]}`;
      const up = await storage(`object/${BUCKET}/${path}`, {
        method: "POST", headers: { "Content-Type": type, "x-upsert": "true" }, body: bytes });
      if (!up.ok) return json({ error: "Falha ao enviar", detail: (await up.text()).slice(0, 200) }, 500);
      return json({ ok: true, path, url: (await signPaths([path]))[path] || null }, 200);
    }
    if (action === "gabSign") {
      const paths = (Array.isArray(p.paths) ? p.paths : []).map(String)
        .filter((x: string) => /^relatorios\/[A-Za-z0-9_\-./]+$/.test(x) && !x.includes("..")).slice(0, 200);
      return json({ ok: true, urls: await signPaths(paths) }, 200);
    }

    // Every question of every correction (to copy a gabarito / barème from).
    if (action === "gabLibrary") {
      const [runs, qs, rq, crit] = await Promise.all([
        rowsAll(`correction_runs?select=id,title,created_at&order=created_at.desc`),
        rowsAll(`correction_questions?select=run_id,question_id,position&order=run_id`),
        rowsAll(`report_questions?select=run_id,question_id,titulo,numero,gabarito_html&order=run_id`),
        rowsAll(`correction_criteria?active=eq.true&select=run_id,question_id&order=run_id`),
      ]);
      const R: Record<string, any> = {}; for (const r of rq) R[`${r.run_id}|${r.question_id}`] = r;
      const nC: Record<string, number> = {}; for (const c of crit) nC[`${c.run_id}|${c.question_id}`] = (nC[`${c.run_id}|${c.question_id}`] || 0) + 1;
      const T: Record<string, any> = {}; for (const r of runs) T[r.id] = r;
      return json({ ok: true, questions: qs.filter((q: any) => T[q.run_id]).map((q: any) => {
        const k = `${q.run_id}|${q.question_id}`, r = R[k];
        return { runId: q.run_id, runTitle: T[q.run_id].title, at: T[q.run_id].created_at, id: q.question_id, position: q.position,
                 titulo: r ? r.titulo : "", numero: r ? r.numero : null, hasGab: !!(r && String(r.gabarito_html || "").trim()), nCrit: nC[k] || 0 };
      }) }, 200);
    }

    // ---- the semester's skills catalog ----
    if (action === "skillsGet") {
      const sem = String(p.semester || "");
      if (!SEMESTER_RE.test(sem)) return json({ error: "Semestre inválido" }, 400);
      const list = await rows(`skills?semester=eq.${enc(sem)}&select=id,nome,ex,position,archived&order=position`);
      return json({ ok: true, skills: list }, 200);
    }
    // First fill: every skill already used in a report (name + exercise list of the most
    // recent report that uses it), in order of first use. Only into an empty catalog.
    if (action === "skillsImport") {
      const sem = String(p.semester || "");
      if (!SEMESTER_RE.test(sem)) return json({ error: "Semestre inválido" }, 400);
      if ((await rows(`skills?semester=eq.${enc(sem)}&select=id&limit=1`)).length) {
        return json({ error: "O catálogo deste semestre já tem competências." }, 409);
      }
      const [rr, rq] = await Promise.all([
        rowsAll(`report_runs?select=run_id,created_at&order=created_at.asc`),
        rowsAll(`report_questions?select=run_id,question_id,numero,feedback&order=run_id`),
      ]);
      const order: Record<string, number> = {}; rr.forEach((r: any, i: number) => { order[r.run_id] = i; });
      rq.sort((a: any, b: any) => (order[a.run_id] ?? 1e9) - (order[b.run_id] ?? 1e9) || (a.numero || 0) - (b.numero || 0));
      const out = new Map<string, any>();
      for (const q of rq) for (const k of (q.feedback?.skills || [])) {
        if (!SKILL_RE.test(String(k.id || ""))) continue;
        const prev = out.get(k.id);
        out.set(k.id, { semester: sem, id: k.id, nome: clean(k.nome, 200) || k.id, ex: cleanEx(k.ex),
                        position: prev ? prev.position : out.size, archived: false,
                        updated_at: new Date().toISOString(), updated_by: who.email });
      }
      const body = [...out.values()];
      if (body.length) {
        const r = await db(`skills`, { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(body) });
        if (!r.ok) return json({ error: "Falha ao importar", detail: (await r.text()).slice(0, 200) }, 500);
      }
      return json({ ok: true, imported: body.length }, 200);
    }
    // Save the whole catalog (order = list order). Missing ids are archived, never deleted.
    if (action === "skillsSave") {
      const sem = String(p.semester || "");
      if (!SEMESTER_RE.test(sem)) return json({ error: "Semestre inválido" }, 400);
      const list = Array.isArray(p.skills) ? p.skills.slice(0, 300) : [];
      const seen = new Set<string>(), body: any[] = [];
      for (const k of list) {
        const id = String(k.id || "").trim();
        if (!SKILL_RE.test(id)) return json({ error: `Identificador inválido: "${id}" (letras minúsculas, números, - e _)` }, 400);
        if (seen.has(id)) return json({ error: `Identificador repetido: ${id}` }, 400);
        seen.add(id);
        const nome = clean(k.nome, 200);
        if (!nome) return json({ error: `Falta o nome de ${id}` }, 400);
        body.push({ semester: sem, id, nome, ex: cleanEx(k.ex), position: body.length, archived: k.archived === true,
                    updated_at: new Date().toISOString(), updated_by: who.email });
      }
      for (const old of await rows(`skills?semester=eq.${enc(sem)}&select=id,nome,ex,archived`)) {
        if (!seen.has(old.id)) body.push({ semester: sem, id: old.id, nome: old.nome, ex: old.ex, position: body.length, archived: true,
                                           updated_at: new Date().toISOString(), updated_by: who.email });
      }
      if (body.length) {
        const r = await db(`skills?on_conflict=semester,id`, {
          method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(body) });
        if (!r.ok) return json({ error: "Falha ao salvar", detail: (await r.text()).slice(0, 200) }, 500);
      }
      return json({ ok: true, saved: body.length }, 200);
    }

    // ---------- Presença (phase 4) ----------
    // Everything the Presença tab needs: the sheets (numbers only), the class days, the
    // teachers' decisions, and the two "never F" sets: who sent an activity in class
    // (opened that day, sent within 150 min of the opening) and who took each exam.
    if (action === "presGet") {
      const sem = String(p.semester || "");
      if (!SEMESTER_RE.test(sem)) return json({ error: "Semestre inválido" }, 400);
      const [sheets, days, decisions, quizzes, emails, layouts] = await Promise.all([
        rowsAll(`attendance_sheets?semester=eq.${enc(sem)}&select=key,file_name,page_no,batch,seq,blank,grp,turma,geom,rows,date_read,image_path,created_at&order=batch,seq`),
        rowsAll(`attendance_days?semester=eq.${enc(sem)}&select=grp,date,status,exam_run,decided_by,decided_at&order=grp`),
        rowsAll(`attendance_decisions?semester=eq.${enc(sem)}&decision=not.is.null&select=matricula,date,decision,by_email,at&order=date`),
        rows(`quizzes?opened_at=not.is.null&select=id,title,opened_at&order=opened_at`),
        rowsAll(`student_emails?select=email,matricula&order=email`),
        rowsAll(`exam_layouts?semester=eq.${enc(sem)}&select=run_id`),
      ]);
      const [y, half] = sem.split("/").map(Number);
      const from = half === 1 ? `${y}-01-01` : `${y}-07-01`, to = half === 1 ? `${y}-07-31` : `${y}-12-31`;
      const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" });
      const emailMat = new Map(emails.map((e: any) => [String(e.email).toLowerCase().trim(), e.matricula]));
      const inClass: any[] = [];
      await Promise.all(quizzes.map(async (q: any) => {
        const d = day.format(new Date(q.opened_at));
        if (d < from || d > to) return;
        const end = new Date(new Date(q.opened_at).getTime() + 150 * 60000).toISOString();
        const subs = await rowsAll(`submissions?quiz_id=eq.${enc(q.id)}&created_at=gte.${enc(q.opened_at)}` +
                                   `&created_at=lte.${enc(end)}&select=student_email&order=id`);
        const mats = new Set<string>();
        for (const s of subs) { const m = emailMat.get(String(s.student_email || "").toLowerCase().trim()); if (m) mats.add(m); }
        if (mats.size) inClass.push({ date: d, quiz: q.id, title: q.title, mats: [...mats] });
      }));
      const runIds = layouts.map((l: any) => l.run_id).filter((r: string) => RUN_RE.test(r));
      const exams: any[] = [];
      if (runIds.length) {
        const list = runIds.map(enc).join(",");
        const [runs, ids] = await Promise.all([
          rows(`correction_runs?id=in.(${list})&select=id,title`),
          rowsAll(`exam_identity?run_id=in.(${list})&matricula=not.is.null&status=in.(auto,confirmed)&select=run_id,matricula`),
        ]);
        for (const r of runs) {
          const mats = ids.filter((i: any) => i.run_id === r.id).map((i: any) => i.matricula);
          if (mats.length) exams.push({ run: r.id, title: r.title, mats });
        }
      }
      return json({ ok: true, sheets, days, decisions, inClass, exams }, 200);
    }

    if (action === "presUpload") {
      const sem = String(p.semester || ""), key = String(p.key || "");
      if (!SEMESTER_RE.test(sem) || !KEY_RE.test(key)) return json({ error: "Página inválida" }, 400);
      const bytes = b64(p.dataBase64);
      const isWebp = bytes && bytes.length > 12 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
                     String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
      if (!isWebp) return json({ error: "Imagem inválida" }, 400);
      if (bytes!.length > 1_500_000) return json({ error: "Imagem muito grande" }, 413);
      const path = presPath(sem, key);
      const up = await storage(`object/${BUCKET}/${path}`, {
        method: "POST", headers: { "Content-Type": "image/webp", "x-upsert": "true" }, body: bytes });
      if (!up.ok) return json({ error: "Falha ao enviar", detail: (await up.text()).slice(0, 200) }, 500);
      return json({ ok: true, path }, 200);
    }

    if (action === "presSaveSheets") {
      const sem = String(p.semester || "");
      if (!SEMESTER_RE.test(sem)) return json({ error: "Semestre inválido" }, 400);
      const list = Array.isArray(p.sheets) ? p.sheets : [];
      if (!list.length || list.length > 100) return json({ error: "Lote inválido" }, 400);
      const body = [];
      for (const x of list) {
        const key = String(x.key || "");
        if (!KEY_RE.test(key)) return json({ error: "Página inválida" }, 400);
        const batch = String(x.batch || "");
        if (!/^[0-9a-z-]{1,40}$/.test(batch)) return json({ error: "Lote inválido" }, 400);
        const grp = x.grp == null ? null : String(x.grp);
        if (grp != null && !GRP_RE.test(grp)) return json({ error: "Dia inválido" }, 400);
        body.push({ semester: sem, key, file_name: clean(x.file_name, 200), page_no: Number(x.page_no) || 0,
          batch, seq: Number(x.seq) || 0, blank: !!x.blank, grp, turma: x.turma ? clean(x.turma, 8) : null,
          geom: cleanGeom(x.geom), rows: cleanPresRows(x.rows), image_path: x.image ? presPath(sem, key) : null,
          created_by: who.email });
      }
      const r = await db(`attendance_sheets?on_conflict=semester,key`, {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(body) });
      if (!r.ok) return json({ error: "Falha ao salvar", detail: (await r.text()).slice(0, 200) }, 500);
      return json({ ok: true, saved: body.length }, 200);
    }

    // Small edits of a sheet: its day, the date read by the local AI, one row's student.
    if (action === "presSheetEdit") {
      const sem = String(p.semester || ""), key = String(p.key || "");
      if (!SEMESTER_RE.test(sem) || !KEY_RE.test(key)) return json({ error: "Página inválida" }, 400);
      const cur = (await rows(`attendance_sheets?semester=eq.${enc(sem)}&key=eq.${enc(key)}&select=rows`))[0];
      if (!cur) return json({ error: "Folha não encontrada" }, 404);
      const patch: Record<string, unknown> = {};
      if ("grp" in p) {
        const grp = p.grp == null ? null : String(p.grp);
        if (grp != null && !GRP_RE.test(grp)) return json({ error: "Dia inválido" }, 400);
        patch.grp = grp;
      }
      if ("dateRead" in p) patch.date_read = p.dateRead == null ? null : clean(p.dateRead, 40);
      if ("row" in p) {
        const idx = Number(p.row), list = Array.isArray(cur.rows) ? cur.rows : [];
        if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) return json({ error: "Linha inválida" }, 400);
        const m = p.matricula == null ? null : String(p.matricula);
        if (m != null && m !== "x" && !MATR_RE.test(m)) return json({ error: "Matrícula inválida" }, 400);
        list[idx] = { ...list[idx], m: m === "x" ? null : m, how: m === "x" ? "x" : m ? "prof" : null, by: who.email };
        patch.rows = list;
      }
      if (!Object.keys(patch).length) return json({ error: "Nada a salvar" }, 400);
      const r = await db(`attendance_sheets?semester=eq.${enc(sem)}&key=eq.${enc(key)}`, {
        method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(patch) });
      if (!r.ok) return json({ error: "Falha ao salvar" }, 500);
      return json({ ok: true }, 200);
    }

    // A teacher's decision on a class day: its date (or back to pending), the exam taken that day.
    if (action === "presSetDay") {
      const sem = String(p.semester || ""), grp = String(p.grp || "");
      if (!SEMESTER_RE.test(sem) || !GRP_RE.test(grp)) return json({ error: "Dia inválido" }, 400);
      const date = p.date == null || p.date === "" ? null : String(p.date);
      if (date != null && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "Data inválida" }, 400);
      const exam = p.examRun == null || p.examRun === "" ? null : String(p.examRun);
      if (exam != null && !RUN_RE.test(exam)) return json({ error: "Prova inválida" }, 400);
      const body = { semester: sem, grp, date, exam_run: exam, status: date && p.confirm !== false ? "confirmado" : "pendente",
                     decided_by: who.email, decided_at: new Date().toISOString() };
      const r = await db(`attendance_days?on_conflict=semester,grp`, {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(body) });
      if (!r.ok) return json({ error: "Falha ao salvar", detail: (await r.text()).slice(0, 200) }, 500);
      return json({ ok: true }, 200);
    }

    if (action === "presDecide") {
      const sem = String(p.semester || ""), m = String(p.matricula || ""), date = String(p.date || "");
      if (!SEMESTER_RE.test(sem) || !MATR_RE.test(m) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "Dados inválidos" }, 400);
      const dec = p.decision == null ? null : String(p.decision);
      if (dec != null && !["P", "F", "-", "?"].includes(dec)) return json({ error: "Decisão inválida" }, 400);
      const r = await db(`attendance_decisions?on_conflict=semester,matricula,date`, {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({ semester: sem, matricula: m, date, decision: dec, by_email: who.email, at: new Date().toISOString() }) });
      if (!r.ok) return json({ error: "Falha ao salvar" }, 500);
      return json({ ok: true }, 200);
    }

    if (action === "presSign") {
      const sem = String(p.semester || "");
      if (!SEMESTER_RE.test(sem)) return json({ error: "Semestre inválido" }, 400);
      const keys = (Array.isArray(p.keys) ? p.keys : []).map(String).filter((k: string) => KEY_RE.test(k)).slice(0, 500);
      const urls = await signPaths(keys.map((k: string) => presPath(sem, k)), 1800);
      const out: Record<string, string> = {};
      for (const k of keys) if (urls[presPath(sem, k)]) out[k] = urls[presPath(sem, k)];
      return json({ ok: true, urls: out }, 200);
    }

    // ---------------- phase 5: Notas e arquivo (supabase/notas.sql) ----------------
    // Everything the final-grade page needs, recomputed from the corrections every time:
    // per exam correction the CURRENT grade of each student (the same math as the reports:
    // latest accept/override not followed by a reopen, sum / base x 100, the run's rounding,
    // capped at 100) and every change of that grade AFTER the report was published (dates
    // already stored in the events); per activity of the semester, who sent it and its
    // class day (the day most students first answered). Attendance comes from presGet.
    if (action === "notasGet") {
      const sem = String(p.semester || "");
      if (!SEMESTER_RE.test(sem)) return json({ error: "Semestre inválido" }, 400);
      const [y, half] = sem.split("/").map(Number);
      const from = half === 1 ? `${y}-01-01` : `${y}-07-01`, to = half === 1 ? `${y}-07-31` : `${y}-12-31`;
      const wFrom = new Date(Date.parse(from) - 30 * 864e5).toISOString(), wTo = new Date(Date.parse(to) + 60 * 864e5).toISOString();
      const [cfg, runs, rr, quizzes, emails] = await Promise.all([
        rows(`final_grade_config?semester=eq.${enc(sem)}&select=config,updated_by,updated_at`),
        rowsAll(`correction_runs?created_at=gte.${enc(wFrom)}&created_at=lte.${enc(wTo)}&select=id,title,source,created_at&order=created_at`),
        rowsAll(`report_runs?select=run_id,title,nota_base,grade_rounding,published,published_at,created_at&order=run_id`),
        rows(`quizzes?opened_at=not.is.null&select=id,title,opened_at&order=opened_at`),
        rowsAll(`student_emails?select=email,matricula&order=email`),
      ]);
      const emailMat = new Map(emails.map((e: any) => [String(e.email).toLowerCase().trim(), e.matricula]));
      const RR = new Map(rr.map((r: any) => [r.run_id, r]));
      const exams = await Promise.all(runs.filter((r: any) => !r.source).map(async (run: any) => {
        const [items, links, crit] = await Promise.all([
          rowsAll(`correction_items?run_id=eq.${enc(run.id)}&select=id,student_key&order=id`),
          rowsAll(`report_students?run_id=eq.${enc(run.id)}&select=student_key,matricula&order=student_key`),
          rowsAll(`correction_criteria?run_id=eq.${enc(run.id)}&active=eq.true&select=points&order=id`),
        ]);
        const st: any = RR.get(run.id);
        const base = st ? Number(st.nota_base) : crit.reduce((s: number, c: any) => s + (Number(c.points) || 0), 0);
        const rounding = st?.grade_rounding === "ceil" ? "ceil" : "round";
        const pubAt: string | null = st ? (st.published_at || (st.published ? st.created_at : null)) : null;
        // a booklet may be linked to more than one matrícula (report_students is per matrícula)
        const keyMat = new Map<string, string[]>();
        for (const l of links) { if (!keyMat.has(l.student_key)) keyMat.set(l.student_key, []); keyMat.get(l.student_key)!.push(l.matricula); }
        const byMat = new Map<string, number[]>(), stuOf = new Map<number, string[]>();
        let unlinked = 0;
        for (const it of items) {
          const em = emailMat.get(String(it.student_key).toLowerCase());
          const ms = keyMat.get(it.student_key) || (em ? [em] : []);
          if (!ms.length) { unlinked++; continue; }
          for (const m of ms) { if (!byMat.has(m)) byMat.set(m, []); byMat.get(m)!.push(it.id); }
          stuOf.set(it.id, ms);
        }
        const ids = [...stuOf.keys()], evs: any[] = [];
        for (let i = 0; i < ids.length; i += 150) {
          evs.push(...await rowsAll(`correction_events?kind=in.(accept,override,reopen)&item_id=in.(${ids.slice(i, i + 150).join(",")})` +
                                    `&select=id,item_id,kind,score,created_at&order=created_at.asc,id.asc`));
        }
        evs.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);
        const g = (pts: number) => {
          const x = pts / base * 100;
          return Math.min(100, rounding === "ceil" ? Math.ceil(x - 1e-9) : Math.round(x));
        };
        const cur = new Map<number, number>(), last = new Map<string, number | string>();
        const changes: Record<string, any[]> = {};
        for (const e of evs) {
          if (e.kind === "reopen") cur.delete(e.item_id); else cur.set(e.item_id, Number(e.score));
          for (const m of stuOf.get(e.item_id)!) {
            const its = byMat.get(m)!;
            const v: number | string = its.every((i) => cur.has(i)) ? g(its.reduce((s, i) => s + cur.get(i)!, 0)) : "incompleta";
            const before = last.get(m);
            if (pubAt && e.created_at > pubAt && before !== undefined && before !== v) {
              (changes[m] ||= []).push({ at: e.created_at, from: before, to: v });
            }
            last.set(m, v);
          }
        }
        const grades: Record<string, number | string> = {};
        for (const m of byMat.keys()) grades[m] = last.has(m) ? last.get(m)! : "incompleta";
        // a grade that went back and forth (e.g. 46 -> 63 -> 55 in five minutes) is shown as one change
        for (const m of Object.keys(changes)) {
          const c = changes[m], first = c[0].from, lastV = c[c.length - 1].to;
          if (first === lastV) delete changes[m];
          else changes[m] = [{ at: c[c.length - 1].at, from: first, to: lastV, steps: c.length }];
        }
        return { id: run.id, title: st?.title || run.title, created_at: run.created_at, base, rounding,
                 published_at: pubAt, unlinked, grades, changes };
      }));
      const dayOf = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" });
      const activities: any[] = [];
      await Promise.all(quizzes.map(async (q: any) => {
        const d = dayOf.format(new Date(q.opened_at));
        if (d < from || d > to) return;
        const subs = await rowsAll(`submissions?quiz_id=eq.${enc(q.id)}&select=student_email,created_at&order=created_at,id`);
        const first = new Map<string, string>();
        for (const s of subs) {
          const m = emailMat.get(String(s.student_email || "").toLowerCase().trim());
          if (m && !first.has(m)) first.set(m, dayOf.format(new Date(s.created_at)));
        }
        const cnt = new Map<string, number>();
        for (const dd of first.values()) cnt.set(dd, (cnt.get(dd) || 0) + 1);
        const day = [...cnt.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] || null;
        activities.push({ id: q.id, title: q.title, opened_at: q.opened_at, day, firstDays: Object.fromEntries(cnt),
                          done: [...first.keys()] });
      }));
      activities.sort((a, b) => String(a.day || a.opened_at).localeCompare(String(b.day || b.opened_at)) || a.id.localeCompare(b.id));
      return json({ ok: true, config: cfg[0]?.config || null, configBy: cfg[0]?.updated_by || null,
                    configAt: cfg[0]?.updated_at || null, exams, activities,
                    runs: runs.map((r: any) => ({ id: r.id, title: r.title, source: r.source || null })) }, 200);
    }

    if (action === "notasSave") {
      const sem = String(p.semester || "");
      if (!SEMESTER_RE.test(sem)) return json({ error: "Semestre inválido" }, 400);
      const c = p.config || {};
      const runIds: Record<string, string> = {};
      for (const k of ["p1", "p2", "p3", "sub", "ee"]) {
        const v = String(c.runs?.[k] || "");
        runIds[k] = RUN_RE.test(v) ? v : "";
      }
      const w = (x: unknown, d: number) => { const n = Number(x); return Number.isFinite(n) && n >= 0 && n <= 1 ? n : d; };
      const acts: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(c.activities || {}).slice(0, 200)) if (RUN_RE.test(k)) acts[k] = !!v;
      const bonus: Record<string, number> = {};
      for (const [k, v] of Object.entries(c.bonus || {}).slice(0, 1000)) {
        const n = Number(v);
        if (MATR_RE.test(k) && Number.isFinite(n) && n !== 0 && Math.abs(n) <= 20) bonus[k] = Math.round(n * 10) / 10;
      }
      const days: Record<string, string> = {};
      for (const [k, v] of Object.entries(c.activityDays || {}).slice(0, 200)) {
        if (RUN_RE.test(k) && /^\d{4}-\d{2}-\d{2}$/.test(String(v))) days[k] = String(v);
      }
      const config = { runs: runIds, weights: { prova: w(c.weights?.prova, 0.3), ativ: w(c.weights?.ativ, 0.1) },
                       activities: acts, activityDays: days, bonus,
                       aulas: Number.isInteger(Number(c.aulas)) && Number(c.aulas) >= 0 && Number(c.aulas) <= 300 ? Number(c.aulas) : 0 };
      const r = await db(`final_grade_config?on_conflict=semester`, {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({ semester: sem, config, updated_by: who.email, updated_at: new Date().toISOString() }),
      });
      if (!r.ok) return json({ error: "Falha ao salvar (rodou supabase/notas.sql?)" }, 500);
      return json({ ok: true, config }, 200);
    }

    // Space used: Storage per folder + the database size (supabase/notas.sql functions).
    if (action === "storageUsage") {
      const [a, b] = await Promise.all([
        db(`rpc/storage_usage`, { method: "POST", body: "{}" }),
        db(`rpc/database_size`, { method: "POST", body: "{}" }),
      ]);
      if (!a.ok || !b.ok) return json({ error: "Falha ao medir o espaço (rodou supabase/notas.sql?)" }, 500);
      const [runs, quizzes] = await Promise.all([
        rowsAll(`correction_runs?select=id,title,source&order=id`), rows(`quizzes?select=id,title&order=id`),
      ]);
      return json({ ok: true, folders: await a.json(), dbBytes: Number(await b.json()),
                    titles: Object.fromEntries([...quizzes.map((q: any) => [q.id, q.title]), ...runs.map((r: any) => [r.id, r.title])]) }, 200);
    }

    // Everything of one correction for the end-of-semester archive: items (with signed
    // image URLs), every event, the barème, the page replacements, the student links.
    if (action === "archiveRun") {
      const runId = String(p.runId || "");
      if (!RUN_RE.test(runId)) return json({ error: "Correção inválida" }, 400);
      const [run, items, crit, qs, links] = await Promise.all([
        rows(`correction_runs?id=eq.${enc(runId)}&select=id,title,source,created_at`),
        rowsAll(`correction_items?run_id=eq.${enc(runId)}&select=id,question_id,student_key,student_name,student_email,image_paths,typed_answer,transcription&order=id`),
        rowsAll(`correction_criteria?run_id=eq.${enc(runId)}&select=question_id,key,label,detail,points,position,active&order=question_id,position`),
        rowsAll(`correction_questions?run_id=eq.${enc(runId)}&select=question_id,prompt,reference,position&order=position`),
        rowsAll(`report_students?run_id=eq.${enc(runId)}&select=student_key,matricula&order=student_key`),
      ]);
      if (!run[0]) return json({ error: "Correção não encontrada" }, 404);
      const ids = items.map((i: any) => i.id), events: any[] = [], versions: any[] = [];
      for (let i = 0; i < ids.length; i += 150) {
        const list = ids.slice(i, i + 150).join(",");
        events.push(...await rowsAll(`correction_events?item_id=in.(${list})&select=id,item_id,kind,score,justification,criteria,actor_email,actor_role,created_at&order=created_at.asc,id.asc`));
        versions.push(...await rowsAll(`page_versions?item_id=in.(${list})&select=item_id,idx,old_path,new_path,by_email,restore,at&order=at`).catch(() => []));
      }
      const paths = [...new Set(items.flatMap((i: any) => Array.isArray(i.image_paths) ? i.image_paths.map(String) : []))];
      return json({ ok: true, run: run[0], items, criteria: crit, questions: qs, links, events, versions,
                    urls: await signPaths(paths as string[], 3600) }, 200);
    }

    return json({ error: "Ação desconhecida" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "Erro interno" }, 500);
  }
});
