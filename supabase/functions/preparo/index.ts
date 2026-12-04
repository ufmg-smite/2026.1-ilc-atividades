// ============================================================
//  Supabase Edge Function: preparo
//  Backend of preparo.html — preparing a semester without Claude.
//  Phase 0: the class roster (from the official UFMG lists, parsed IN THE
//  BROWSER with pdf.js — only the extracted rows reach this function) and the
//  course calendar (class weekdays per turma, holidays, extra classes).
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

// ---------- validation ----------
const SEMESTER_RE = /^\d{4}\/[12]$/;               // "2026/2", as printed on the lists
const MATR_RE = /^\d{6,12}$/;
const TURMA_RE = /^[A-Za-z0-9]{0,8}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STATUSES = new Set(["ativo", "cancelado", "trancado"]);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const clean = (s: unknown, max: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const validDate = (s: string) => DATE_RE.test(s) && !isNaN(new Date(s + "T00:00:00Z").getTime());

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
      const b = await rows(`course_calendar?select=semester`);
      const set = new Set<string>([...a.map((r) => r.semester), ...b.map((r) => r.semester)]);
      return json({ ok: true, semesters: [...set].sort().reverse() }, 200);
    }

    if (action === "getSemester") {
      const sem = String(p.semester || "");
      if (!SEMESTER_RE.test(sem)) return json({ error: "Semestre inválido (ex.: 2026/2)" }, 400);
      const roster = await rowsAll(
        `roster?semester=eq.${enc(sem)}&select=matricula,nome,turma,email,status,obs,source,updated_at,updated_by` +
        `&order=turma,nome`,
      );
      const cal = (await rows(`course_calendar?semester=eq.${enc(sem)}&select=*`))[0] || null;
      // Days with an in-class activity = the day each activity was opened.
      const quizzes = await rows(
        `quizzes?opened_at=not.is.null&select=id,title,opened_at,archived&order=opened_at`,
      );
      const activities = quizzes.map((q) => ({ id: q.id, title: q.title, openedAt: q.opened_at, archived: !!q.archived }));
      return json({ ok: true, roster, calendar: cal, activities }, 200);
    }

    // The day each activity was really done: the (Brasília) day on which most
    // students first sent an answer. `opened_at` is the LAST opening, so a reopened
    // activity would land on the wrong day. Loaded on demand (reads submissions).
    if (action === "activityDays") {
      const quizzes = await rows(`quizzes?opened_at=not.is.null&select=id`);
      const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo" });
      const out: Record<string, any> = {};
      await Promise.all(quizzes.map(async (q) => {
        const subs = await rowsAll(
          `submissions?quiz_id=eq.${enc(q.id)}&select=student_name,student_email,created_at&order=created_at,id`,
        );
        const first = new Map<string, string>();          // student -> day of first submission
        for (const r of subs) {
          const k = (r.student_email || "").toLowerCase() || (r.student_name || "").toLowerCase();
          if (k && !first.has(k)) first.set(k, day.format(new Date(r.created_at)));
        }
        const per: Record<string, number> = {};
        for (const d of first.values()) per[d] = (per[d] || 0) + 1;
        const ranked = Object.entries(per).sort((a, b) => b[1] - a[1]);
        out[q.id] = { students: first.size, days: ranked.slice(0, 3).map(([d, n]) => ({ date: d, n })) };
      }));
      return json({ ok: true, days: out }, 200);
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

    if (action === "saveCalendar") {
      const sem = String(p.semester || "");
      if (!SEMESTER_RE.test(sem)) return json({ error: "Semestre inválido" }, 400);
      const start = String(p.start || ""), end = String(p.end || "");
      if (start && !validDate(start)) return json({ error: "Data de início inválida" }, 400);
      if (end && !validDate(end)) return json({ error: "Data de fim inválida" }, 400);
      if (start && end && end < start) return json({ error: "O fim vem antes do início" }, 400);
      const schedule: Record<string, number[]> = {};
      for (const [t, days] of Object.entries(p.schedule || {})) {
        const turma = clean(t, 8).toUpperCase();
        if (!turma || !TURMA_RE.test(turma)) return json({ error: `Turma inválida: ${t}` }, 400);
        const ds = [...new Set((Array.isArray(days) ? days : []).map(Number))]
          .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort();
        schedule[turma] = ds;
      }
      const exceptions: any[] = [];
      for (const x of (Array.isArray(p.exceptions) ? p.exceptions : []).slice(0, 200)) {
        const date = String(x.date || "");
        if (!validDate(date)) return json({ error: `Data inválida: ${date}` }, 400);
        const kind = x.kind === "extra" ? "extra" : "sem_aula";
        const turma = x.turma ? clean(x.turma, 8).toUpperCase() : null;
        if (turma && !TURMA_RE.test(turma)) return json({ error: `Turma inválida: ${x.turma}` }, 400);
        exceptions.push({ date, turma, kind, note: clean(x.note, 120) });
      }
      exceptions.sort((a, b) => a.date.localeCompare(b.date));
      const res = await db(`course_calendar?on_conflict=semester`, {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({
          semester: sem, start_date: start || null, end_date: end || null, schedule, exceptions,
          updated_at: new Date().toISOString(), updated_by: who.email,
        }),
      });
      if (!res.ok) return json({ error: "Falha ao salvar", detail: (await res.text()).slice(0, 200) }, 500);
      return json({ ok: true }, 200);
    }

    return json({ error: "Ação desconhecida" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "Erro interno" }, 500);
  }
});
