// ============================================================
//  Presença — pure logic (no DOM; used by preparo-presenca.js and by the offline
//  regression test). Port of the rules of pipeline/attendance.py (2026/2):
//    - a printed row is attributed to a student only if EVERY digit of the matrícula
//      agrees with the reading (else: candidates, for the teacher);
//    - P = clearly signed; F = box clearly empty (also in a slightly larger box), on a sheet
//      that is not faint overall; anything else "?";
//    - whoever sent that day's in-class activity, or took an exam that day, is never "F";
//    - "-" = not printed on that day's list (the two alphabetical neighbours are on
//      consecutive rows of the same sheet); a row that was simply not read is "?";
//    - a teacher's decision wins.
// ============================================================

export const TH = {
  ACCEPT: 0.10,      // every digit of the matrícula within 0.10 of the best digit at its position
  P_INK: 0.02, P_CC: 100,   // clearly signed: ink fraction in the box, or one stroke of 100+ px
  F_INK: 0.0015, F_CC: 15,  // clearly empty (nominal AND enlarged box)
  PAGE_LOW: 0.015,          // sheet's median ink below this: faint scan, no "F" on it
  LIMIT: 0.25,              // more than 25% absences
  LINK: 0.5,                // two sheets with half of their students in common = same list page
};

const COLL = new Intl.Collator("pt-BR", { sensitivity: "base" });

// roster: [{matricula, nome, turma, status}] -> lookup tables
export function rosterIndex(roster) {
  const by = new Map(roster.map((r) => [r.matricula, r]));
  const ten = roster.filter((r) => /^\d{10}$/.test(r.matricula));
  const digits = ten.map((r) => Array.from(r.matricula, Number));
  const order = new Map();                           // turma -> [matrícula] in list order (by name)
  for (const r of roster) { if (!order.has(r.turma)) order.set(r.turma, []); order.get(r.turma).push(r); }
  const rank = new Map();
  for (const [t, list] of order) {
    list.sort((a, b) => COLL.compare(a.nome, b.nome) || a.matricula.localeCompare(b.matricula));
    order.set(t, list.map((r) => r.matricula));
    list.forEach((r, i) => rank.set(r.matricula, [t, i]));
  }
  return { by, ten, digits, order, rank };
}

// S: 100 scores (position-major) -> {cands: matrículas accepted (best first), top: 3 closest [mat, dfc], raw}
export function decodeRow(S, R) {
  const mx = [], raw = [];
  for (let j = 0; j < 10; j++) {
    let b = -2, d = 0;
    for (let k = 0; k < 10; k++) if (S[10 * j + k] > b) { b = S[10 * j + k]; d = k; }
    mx.push(b); raw.push(d);
  }
  const list = [];
  R.digits.forEach((dg, i) => {
    let tot = 0, dfc = 0;
    for (let j = 0; j < 10; j++) { const v = S[10 * j + dg[j]]; tot += v; dfc = Math.max(dfc, mx[j] - v); }
    list.push([R.ten[i].matricula, tot, dfc]);
  });
  const cands = list.filter((x) => x[2] <= TH.ACCEPT).sort((a, b) => b[1] - a[1]).map((x) => x[0]);
  const top = [...list].sort((a, b) => a[2] - b[2] || b[1] - a[1]).slice(0, 3).map((x) => [x[0], Math.round(x[2] * 1000) / 1000]);
  return { cands, top, raw: raw.join("") };
}

// Rows of one sheet (top to bottom), each {cands}: a student appears once per sheet, and the
// list is in alphabetical order -> settles rows that fit two students. Returns matrícula|null per row.
export function resolveSheet(dec, R) {
  const A = dec.map((d) => (d.cands.length === 1 ? d.cands[0] : null));
  let changed = true;
  while (changed) {
    changed = false;
    const taken = new Set(A.filter(Boolean));
    dec.forEach((d, i) => {
      if (A[i] || d.cands.length < 2) return;
      const left = d.cands.filter((m) => !taken.has(m));
      if (left.length === 1) { A[i] = left[0]; taken.add(left[0]); changed = true; return; }
      let lo = null, hi = null;
      for (let j = i - 1; j >= 0; j--) if (A[j]) { lo = R.rank.get(A[j]); break; }
      for (let j = i + 1; j < A.length; j++) if (A[j]) { hi = R.rank.get(A[j]); break; }
      const fit = left.filter((m) => {
        const r = R.rank.get(m);
        return r && (!lo || (r[0] === lo[0] && r[1] > lo[1])) && (!hi || (r[0] === hi[0] && r[1] < hi[1]));
      });
      if (fit.length === 1) { A[i] = fit[0]; taken.add(fit[0]); changed = true; }
    });
  }
  return A;
}

export function sheetTurma(rows, R) {
  const c = new Map();
  for (const r of rows) { const t = r.m && R.by.get(r.m)?.turma; if (t != null) c.set(t, (c.get(t) || 0) + 1); }
  let best = null, n = 0;
  for (const [t, k] of c) if (k > n) { best = t; n = k; }
  return best;
}

// Ink -> P / F / ?  (med: the sheet's median ink)
export function markOf(r, med) {
  if (r.ic >= TH.P_INK || r.cc >= TH.P_CC) return { mark: "P", why: "" };
  if (r.icw < TH.F_INK && r.ccw < TH.F_CC) {
    if (med < TH.PAGE_LOW) return { mark: "?", why: "caixa vazia, mas a folha está com pouca tinta no geral" };
    return { mark: "F", why: "" };
  }
  return { mark: "?", why: `pouca tinta na caixa (tinta ${r.ic.toFixed(3)}, maior traço ${r.cc} px)` };
}

const studentsOf = (sh) => new Set(sh.rows.map((r) => r.m).filter(Boolean));
export function samePage(a, b) {
  const A = studentsOf(a), B = studentsOf(b);
  if (!A.size || !B.size) return false;
  let n = 0; for (const m of A) if (B.has(m)) n++;
  return n >= TH.LINK * Math.min(A.size, B.size);
}

// New sheets of one upload, in scanning order -> class days: a new day starts when a list
// page repeats. Returns grp per sheet key.
export function groupBatch(sheets, batch) {
  const out = {}; let cur = [], n = 1;
  for (const s of sheets) {
    if (s.blank || !s.rows.some((r) => r.m)) continue;
    if (cur.some((o) => samePage(o, s))) { n++; cur = []; }
    cur.push(s); out[s.key] = `${batch}-${n}`;
  }
  return out;
}

export function parseRead(t, year) {
  const m = String(t || "").match(/(\d{1,2})\s*[\/.-]\s*(\d{1,2})/);
  if (!m) return null;
  const d = +m[1], mo = +m[2];
  if (d < 1 || d > 31 || mo < 1 || mo > 12) return null;
  return `${year}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
export const br = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : "");

function phi(pairs) {                      // pairs: [x 0/1, y 0/1]
  let a = 0, b = 0, c = 0, d = 0;
  for (const [x, y] of pairs) { if (x && y) a++; else if (x) b++; else if (y) c++; else d++; }
  const den = Math.sqrt((a + b) * (c + d) * (a + c) * (b + d));
  return den ? (a * d - b * c) / den : null;
}

// Every class day (group of sheets): its date and how sure we are.
//   confirmado: chosen by a teacher;
//   auto: the handwritten dates read on its sheets all agree, on two sheets or more (or on one
//         sheet, confirmed by the activity sent in class that day), nothing contradicts them,
//         and no other day already has these pages;
//   pendente: anything else -> the teacher's queue, with a suggestion.
//   emissions: Set of ISO dates printed as "Emissão" on the imported lists.
export function dayProposals(data, R, year, emissions = new Set()) {
  const groups = new Map();
  for (const s of data.sheets) if (s.grp && !s.blank) { if (!groups.has(s.grp)) groups.set(s.grp, []); groups.get(s.grp).push(s); }
  const dayRow = new Map((data.days || []).map((d) => [d.grp, d]));
  const evid = new Map();                  // date -> {mats, labels}
  for (const e of data.inClass || []) {
    if (!evid.has(e.date)) evid.set(e.date, { mats: new Set(), labels: [] });
    const v = evid.get(e.date); e.mats.forEach((m) => v.mats.add(m)); v.labels.push(e.title || e.quiz);
  }
  const out = [];
  for (const [grp, sheets] of groups) {
    const marks = new Map();
    for (const s of sheets) for (const r of s.rows) if (r.m) {
      const k = markOf(r, s.geom?.med ?? 1).mark;
      if (k !== "?") marks.set(r.m, k === "P" ? 1 : 0);
    }
    const corr = (set) => phi([...marks].map(([m, x]) => [x, set.has(m) ? 1 : 0]));
    const evidence = [];
    for (const [date, v] of evid) {
      const p = corr(v.mats);
      if (p != null && p >= 0.2) evidence.push({ date, label: v.labels.join(", "), phi: Math.round(p * 100) / 100 });
    }
    evidence.sort((a, b) => b.phi - a.phi);
    const exams = (data.exams || []).map((e) => ({ run: e.run, title: e.title, phi: corr(new Set(e.mats)) }))
      .filter((e) => e.phi != null && e.phi >= 0.5).sort((a, b) => b.phi - a.phi);
    // a read equal to the printed "Emissão" date of a list is the printed date, not a handwritten one
    const emitted = sheets.map((s) => parseRead(s.date_read, year)).filter((d) => d && emissions.has(d));
    const reads = sheets.map((s) => parseRead(s.date_read, year)).filter((d) => d && !emissions.has(d));
    const distinct = [...new Set(reads)];
    const row = dayRow.get(grp);
    const g = { grp, sheets, reads, evidence, examSuggest: exams[0]?.run || null, examRun: row?.exam_run || null,
                date: null, status: "pendente", why: "", suggestion: null };
    if (row && row.status === "confirmado" && row.date) { g.date = row.date; g.status = "confirmado"; }
    else {
      const freq = new Map(); reads.forEach((d) => freq.set(d, (freq.get(d) || 0) + 1));
      const mostRead = [...freq].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
      g.suggestion = mostRead || evidence[0]?.date || null;
      if (!reads.length) g.why = emitted.length ? "só foi lida a data de emissão impressa na lista" : "nenhuma data escrita foi lida nas folhas";
      else if (distinct.length > 1) g.why = `datas diferentes lidas nas folhas: ${distinct.map(br).join(", ")}`;
      else {
        const D = distinct[0], ev = evidence.find((e) => e.date === D);
        const other = evidence.find((e) => e.date !== D && e.phi >= 0.4 && e.phi >= (ev ? ev.phi : 0) + 0.2);
        if (other) g.why = `a data lida (${br(D)}) não combina com quem enviou atividade em aula (${br(other.date)} combina melhor)`;
        else if (reads.length < 2 && !(ev && ev.phi >= 0.3 && evidence[0] === ev))
          g.why = `data lida em uma folha só (${br(D)}), sem atividade em aula que a confirme`;
        else { g.date = D; g.status = "auto"; }
      }
    }
    out.push(g);
  }
  // the same list page twice on one date -> both days to the queue
  for (const a of out) for (const b of out) {
    if (a === b || !a.date || a.date !== b.date || a.status === "confirmado") continue;
    if (a.sheets.some((x) => b.sheets.some((y) => samePage(x, y)))) {
      a.why = `outro dia com as mesmas folhas também está em ${br(a.date)}`;
      a.suggestion = a.date; a.date = null; a.status = "pendente";
    }
  }
  return out.sort((a, b) => (a.date || a.suggestion || "9").localeCompare(b.date || b.suggestion || "9") || a.grp.localeCompare(b.grp));
}

// The attendance table. days: from dayProposals. -> {dates, students, cell(m, date)}
export function computeGrid(data, R, days) {
  const dates = [...new Set(days.filter((g) => g.date).map((g) => g.date))].sort();
  const dec = new Map((data.decisions || []).map((d) => [`${d.matricula}|${d.date}`, d]));
  const inClass = new Map();
  for (const e of data.inClass || []) { if (!inClass.has(e.date)) inClass.set(e.date, new Set()); e.mats.forEach((m) => inClass.get(e.date).add(m)); }
  const examOf = new Map((data.exams || []).map((e) => [e.run, new Set(e.mats)]));
  const RANKP = { P: 3, "?": 2, F: 1 };
  const cells = new Map();                  // "m|date" -> cell
  const students = [...R.by.values()].filter((r) => r.status === "ativo")
    .sort((a, b) => COLL.compare(a.nome, b.nome));
  for (const date of dates) {
    const gs = days.filter((g) => g.date === date), sheets = gs.flatMap((g) => g.sheets);
    const exam = new Set();
    for (const g of gs) { const run = g.examRun || g.examSuggest; if (run && examOf.has(run)) examOf.get(run).forEach((m) => exam.add(m)); }
    const cls = inClass.get(date) || new Set();
    const loc = new Map();                  // matrícula -> {mark, why, key, idx}
    for (const s of sheets) {
      const ys = s.rows.map((r) => r.y), gaps = ys.slice(1).map((y, i) => y - ys[i]).sort((a, b) => a - b);
      s._pitch = gaps.length ? gaps[gaps.length >> 1] : 30;
      s.rows.forEach((r, idx) => {
        if (!r.m) return;
        const mk = markOf(r, s.geom?.med ?? 1), old = loc.get(r.m);
        if (!old || RANKP[mk.mark] > RANKP[old.mark]) loc.set(r.m, { ...mk, key: s.key, idx, sheet: s });
      });
    }
    const turmaHasSheet = new Set(sheets.map((s) => s.turma));
    for (const st of students) {
      const m = st.matricula; let c;
      const L = loc.get(m);
      if (L) {
        c = { mark: L.mark, why: L.why, key: L.key, idx: L.idx };
        if (c.mark === "F" && (cls.has(m) || exam.has(m))) {
          c = { ...c, mark: "?", why: cls.has(m) ? "caixa vazia, mas enviou a atividade durante a aula neste dia"
                                                  : "caixa vazia, mas fez a prova neste dia" };
        }
      } else c = notOnSheets(m, st.turma, loc, R, turmaHasSheet);
      c.auto = c.mark;
      const d = dec.get(`${m}|${date}`);
      if (d && d.decision) { c.mark = d.decision; c.decided = d; }
      cells.set(`${m}|${date}`, c);
    }
  }
  const N = dates.length;
  const summary = students.map((st) => {
    const row = dates.map((d) => cells.get(`${st.matricula}|${d}`));
    const P = row.filter((c) => c.mark === "P").length, F = row.filter((c) => c.mark === "F").length;
    const Q = row.filter((c) => c.mark === "?").length, counted = row.filter((c) => c.mark !== "-").length;
    return { st, P, F, Q, counted, near: counted > 0 && F + Q > TH.LIMIT * counted, over: F > TH.LIMIT * N };
  });
  return { dates, cells, students, summary, N };
}

// Not found on the day's sheets: not printed ("-") only if the alphabetical neighbours are on
// consecutive rows of the same sheet; otherwise "?" (row not read, sheet missing…).
function notOnSheets(m, turma, loc, R, turmaHasSheet) {
  if (!turmaHasSheet.has(turma)) return { mark: "?", why: "nenhuma folha desta turma neste dia" };
  const list = R.order.get(turma) || [], i = list.indexOf(m);
  let prev = null, next = null;
  for (let j = i - 1; j >= 0; j--) if (loc.has(list[j])) { prev = loc.get(list[j]); break; }
  for (let j = i + 1; j < list.length; j++) if (loc.has(list[j])) { next = loc.get(list[j]); break; }
  if (prev && next && prev.key === next.key && next.idx === prev.idx + 1) {
    const s = prev.sheet, gap = s.rows[next.idx].y - s.rows[prev.idx].y;
    if (gap <= 1.5 * s._pitch) return { mark: "-", why: "não consta na lista impressa deste dia" };
  }
  const near = prev || next;
  return { mark: "?", why: "linha não encontrada na folha deste dia", key: near ? near.key : null,
           between: prev && next && prev.key === next.key ? [prev.idx, next.idx] : null,
           idx: near ? near.idx : null, approx: true };
}
