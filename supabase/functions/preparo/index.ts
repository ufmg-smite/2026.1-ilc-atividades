// ============================================================
//  Supabase Edge Function: preparo
//  Backend of preparo.html — preparing a semester without Claude.
//  Phase 0: the class roster (from the official UFMG lists, parsed IN THE
//  BROWSER with pdf.js — only the extracted rows reach this function).
//
//  TEACHERS ONLY. Separate from `correction` on purpose: a bug while preparing
//  a semester must never break a correction in progress.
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

// ---------- validation ----------
const SEMESTER_RE = /^\d{4}\/[12]$/;               // "2026/2", as printed on the lists
const MATR_RE = /^\d{6,12}$/;
const TURMA_RE = /^[A-Za-z0-9]{0,8}$/;
const STATUSES = new Set(["ativo", "cancelado", "trancado"]);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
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

    return json({ error: "Ação desconhecida" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "Erro interno" }, 500);
  }
});
