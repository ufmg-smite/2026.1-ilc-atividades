// ============================================================
//  Final grades (preparo.html, tab "Notas e arquivo") — pure rules, no DOM, no network,
//  so the regression test can run them on this semester's data (Deno or the browser).
//
//  Rules decided with the teacher (08/12 and 10/12/2026):
//   - semester grade = w·(P1 + P2 + P3) + v·atividades + bônus, rounded to the nearest
//     integer (w = 0,3, v = 0,1 by default, editable);
//   - the substitutiva only takes the place of an exam NOT taken (never of a low grade);
//   - exame especial (Haniel's rule): final = max(semester, min(exame especial, 60));
//   - atividades = participation: activities sent among the class days the student was
//     present (P) and that had a mandatory activity, over those days;
//   - more than 25% of absences (F over the semester's classes, the number typed in the form;
//     not typed = not judged) = reprovado por frequência, whatever the grade;
//   - bonus: per student, typed when generating the secretaria CSV.
// ============================================================

export const TH = { PASS: 60, LOW: 40, EE_CAP: 60, FREQ: 0.25 };
export const SLOTS = ["p1", "p2", "p3", "sub", "ee"];
export const SLOT_LABEL = { p1: "Prova 1", p2: "Prova 2", p3: "Prova 3", sub: "Substitutiva", ee: "Exame especial" };

const round = (x) => Math.floor(x + 0.5 + 1e-9);

// Best guess of which correction is which exam, from the titles (the teacher confirms).
export function guessRuns(exams) {
  const out = {};
  const pick = (re) => (exams.find((e) => re.test(norm(e.title))) || {}).id || "";
  out.p1 = pick(/prova\s*1\b/); out.p2 = pick(/prova\s*2\b/); out.p3 = pick(/prova\s*3\b/);
  out.sub = pick(/substitutiva/); out.ee = pick(/exame\s*especial/);
  return out;
}
function norm(s) { return String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase(); }

// Class day of an activity: the teacher's choice if any; else, among the days with an
// attendance list, the one on which most students sent it for the first time (an activity
// opened in class but mostly sent the next day still belongs to the class); else the day
// most students first sent it.
export function classDay(a, dates, override) {
  if (override) return override;
  const c = Object.entries(a.firstDays || {}).filter(([d]) => dates.has(d))
    .sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
  return c.length ? c[0][0] : a.day || null;
}

// Participation grade. activities: [{id, day, firstDays, done:[mat]}]; counts: {id: bool}
// (missing = counts); days: {id: date} chosen by the teacher; grid: presenca-logic
// computeGrid result. Returns {mat: {num, den, pct}}, each activity's class day and the
// activities whose day has no attendance list (they cannot be counted for anyone).
export function activityGrades(activities, counts, grid, mats, days) {
  const dates = new Set(grid ? grid.dates : []);
  const dayOf = {};
  for (const a of activities) dayOf[a.id] = classDay(a, dates, days?.[a.id]);
  const used = activities.filter((a) => (counts?.[a.id] ?? true) && dayOf[a.id]);
  const noList = used.filter((a) => !dates.has(dayOf[a.id])).map((a) => a.id);
  const out = {};
  for (const m of mats) {
    let num = 0, den = 0;
    for (const a of used) {
      const day = dayOf[a.id];
      if (!dates.has(day)) continue;
      const c = grid.cells.get(`${m}|${day}`);
      if (!c || c.mark !== "P") continue;
      den++; if (a.doneSet ? a.doneSet.has(m) : a.done.includes(m)) num++;
    }
    out[m] = { num, den, pct: den ? 100 * num / den : null };
  }
  return { grades: out, noList, dayOf };
}

// One student. g: {p1,p2,p3,sub,ee} each a number, "incompleta" or null (not taken);
// ativ: percentage or null; bonus: number; freq: {F, N} absences over dated classes.
export function finalOf(g, ativ, bonus, freq, weights) {
  const w = weights?.prova ?? 0.3, v = weights?.ativ ?? 0.1;
  const pend = [];
  for (const k of ["p1", "p2", "p3", "sub", "ee"]) if (g[k] === "incompleta") pend.push(k);
  const exams = [g.p1, g.p2, g.p3].map((x) => (typeof x === "number" ? x : null));
  let usedSub = null;
  if (typeof g.sub === "number") {
    const i = exams.indexOf(null);
    if (i >= 0) { exams[i] = g.sub; usedSub = ["p1", "p2", "p3"][i]; }
  }
  const raw = w * exams.reduce((s, x) => s + (x || 0), 0) + v * (ativ || 0) + (bonus || 0);
  const semester = Math.max(0, Math.min(100, round(raw)));
  const ee = typeof g.ee === "number" ? g.ee : null;
  const final = ee != null ? Math.max(semester, Math.min(ee, TH.EE_CAP)) : semester;
  const over = !!(freq && freq.N > 0 && freq.F > TH.FREQ * freq.N);
  let result;
  if (pend.length) result = "PENDENTE";
  else if (over) result = "REPROVADO POR FREQUÊNCIA";
  else if (final >= TH.PASS) result = "APROVADO";
  else if (final >= TH.LOW && ee == null) result = "ESPECIAL";
  else result = "REPROVADO";
  return { raw, semester, final, usedSub, over, result, pending: pend };
}

// The whole class. exams: notasGet exams; cfg: saved config; students: roster rows;
// grid: computeGrid result; activities: notasGet activities.
export function computeAll({ exams, cfg, students, grid, activities }) {
  const byId = new Map(exams.map((e) => [e.id, e]));
  const runs = cfg?.runs || {};
  const acts = activities.map((a) => ({ ...a, doneSet: new Set(a.done) }));
  const active = students.filter((s) => s.status === "ativo");
  const A = activityGrades(acts, cfg?.activities || {}, grid, active.map((s) => s.matricula), cfg?.activityDays || {});
  // Absence limit over the semester's classes, as typed by the teacher (exam days and classes
  // without a scanned list included). Not typed = frequency not judged: the dated lists alone
  // (24 in 2026/2, against 30 classes) would fail present students.
  const NA = cfg?.aulas > 0 ? cfg.aulas : 0;
  const freqOf = new Map((grid?.summary || []).map((x) => [x.st.matricula, { F: x.F, N: NA, Q: x.Q }]));
  const rows = students.map((s) => {
    const m = s.matricula, g = {};
    for (const k of SLOTS) {
      const e = byId.get(runs[k]);
      g[k] = e && m in e.grades ? e.grades[m] : null;
    }
    const a = A.grades[m] || { num: 0, den: 0, pct: null };
    const bonus = Number(cfg?.bonus?.[m] || 0);
    const freq = freqOf.get(m) || { F: 0, N: NA, Q: 0 };
    if (s.status !== "ativo") return { st: s, g, ativ: a, bonus, freq, r: { result: s.status.toUpperCase(), final: null, semester: null } };
    return { st: s, g, ativ: a, bonus, freq, r: finalOf(g, a.pct, bonus, freq, cfg?.weights) };
  });
  return { rows, noList: A.noList, dayOf: A.dayOf };
}

// Grade changes made after each exam's report was published (reconstructed from the
// correction events by the server). Returns flat rows, newest first.
export function changesAfterPublication(exams, cfg, names) {
  const slotOf = {};
  for (const [k, id] of Object.entries(cfg?.runs || {})) if (id) slotOf[id] = k;
  const out = [];
  for (const e of exams) for (const [m, list] of Object.entries(e.changes || {})) for (const c of list) {
    out.push({ matricula: m, nome: names.get(m) || "", exam: e.title, slot: slotOf[e.id] || null,
               published: e.published_at, at: c.at, from: c.from, to: c.to, steps: c.steps || 1 });
  }
  return out.sort((a, b) => b.at.localeCompare(a.at));
}

export function histogram(values, step = 10) {
  const bins = Array.from({ length: Math.ceil(100 / step) }, (_, i) => ({ from: i * step, to: Math.min(100, i * step + step - 1), n: 0 }));
  bins[bins.length - 1].to = 100;
  for (const v of values) if (typeof v === "number") bins[Math.min(bins.length - 1, Math.floor(v / step))].n++;
  return bins;
}
