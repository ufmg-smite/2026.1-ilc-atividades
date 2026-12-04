// ============================================================
//  Exam scans in the browser (ES module, used by preparo.html).
//   - render PDF pages with pdf.js (RENDER_DPI);
//   - analyse them in a pool of Web Workers (exam-worker.js, OpenCV.js);
//   - group the pages into booklets (no fixed rule: works with stacks scanned in
//     either order and pages upside down);
//   - match booklets to the class list from the 10 matrícula digits (one-to-one,
//     Hungarian algorithm); only ambiguous cases go to the confirmation queue.
//  Nothing here sends data anywhere: the caller uploads the results.
// ============================================================
export const RENDER_DPI = 200;

export async function renderPage(page, dpi = RENDER_DPI) {
  const vp = page.getViewport({ scale: dpi / 72 });
  const c = document.createElement("canvas");
  c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  const img = ctx.getImageData(0, 0, c.width, c.height);
  c.width = c.height = 0;
  return { w: img.width, h: img.height, rgba: img.data.buffer };
}

// ---------------------------------------------------------------- worker pool
export class Pool {
  constructor(url, n) {
    this.n = Math.max(1, n || Math.min(3, Math.max(1, Math.floor((navigator.hardwareConcurrency || 2) / 2))));
    this.ws = []; this.rid = 0; this.pending = new Map();
    for (let i = 0; i < this.n; i++) {
      const w = new Worker(url);
      w.onmessage = (e) => { const p = this.pending.get(e.data.rid); if (p) { this.pending.delete(e.data.rid); p(e.data); } };
      w.onerror = (e) => { for (const [, p] of this.pending) p({ ok: false, error: e.message || "erro no worker" }); this.pending.clear(); };
      this.ws.push(w);
    }
  }
  call(i, msg, transfer) {
    return new Promise((res) => {
      const rid = ++this.rid; this.pending.set(rid, res);
      this.ws[i].postMessage({ ...msg, rid }, transfer || []);
    });
  }
  // Every worker gets its own copy of the template (buffers are cloned, not transferred).
  async setTemplate(pages, regions) {
    const rs = await Promise.all(this.ws.map((_, i) => this.call(i, { cmd: "template", pages, regions })));
    const bad = rs.find((r) => !r.ok);
    if (bad) throw new Error(bad.error);
    return rs[0];
  }
  terminate() { this.ws.forEach((w) => w.terminate()); }
}

// Render + analyse a list of scan pages [{key, page (pdf.js page)}], `n` at a time.
// onResult(key, result) is called as each page finishes (in completion order).
export async function analyse(pool, jobs, onResult, shouldStop) {
  let next = 0;
  const hint = {};                       // file -> orientation of its last clearly identified page
  async function lane(i) {
    while (next < jobs.length) {
      if (shouldStop && shouldStop()) return;
      const job = jobs[next++];
      let r;
      try {
        const img = await job.render();
        const flipHint = hint[job.file];
        r = await pool.call(i, { cmd: "page", id: job.key, flipHint, ...img }, [img.rgba]);
        if (r.ok && r.score >= 40) hint[job.file] = !!r.flip;
      } catch (e) { r = { ok: false, error: String(e && e.message || e) }; }
      await onResult(job.key, r);
    }
  }
  await Promise.all(pool.ws.map((_, i) => lane(i)));
}

// ---------------------------------------------------------------- booklets
// pages: in scanning order [{key, file, scores: [[n per model page] upright, [..] upside down], ink}]
// -> {booklets: [{pages: {pos: key}, flips: {pos: bool}, inferred: [pos], extras: [key], missing: [pos]}],
//     loose: [key], blank: [key]}
// Sequence decoding (Viterbi): each page's ORB scores against every model page, plus the
// natural order of a booklet (1, 2, …, N, then a new booklet — or N, …, 1 for a stack scanned
// in reverse; the direction is decided per file by majority). So a nearly empty answer page
// that matches nothing is still placed by its position, a stray strong match that breaks the
// order is overruled, and missing pages cost a penalty instead of shifting everything.
// Pages that fit no position (scratch paper) become extras of the current booklet, for the
// teacher to confirm. Nearly empty pages (blank backs) are an option of the same decoding,
// not a pre-filter: a sparse answer page that sits where a booklet page is expected is placed
// there (as "deduced"), a blank back between pages is set aside. Only empty scans are forced out.
export const BLANK_INK = 0.004;                 // below this a page MAY be a blank back
const EMPTY_INK = 0.001;                        // below this it IS one
const EMIT = (n) => 0.15 * Math.min(n, 80);     // evidence of an ORB match with n inliers
const EMIT_EXTRA = EMIT(20);                    // a page matching nothing better than 20 inliers
const SKIP = 4;                                 // cost of each missing page
const EMIT_BLANK = EMIT(25);                    // a nearly empty page as a blank back
export function groupBooklets(pages, N) {
  const blank = [], seq = [];
  for (const p of pages) (p.ink < EMPTY_INK ? blank : seq).push(p);
  // direction per file, from the confident pages
  const dir = {}, byFile = {};
  for (const p of seq) (byFile[p.file] = byFile[p.file] || []).push(p);
  for (const [f, ps] of Object.entries(byFile)) {
    let up = 0, down = 0, prev = null;
    for (const p of ps) {
      const best = Math.max(...p.scores[0], ...p.scores[1]);
      if (best < 25) { prev = null; continue; }
      const t = Math.max(p.scores[0].indexOf(best), p.scores[1].indexOf(best)) + 1;
      if (prev) { if (t === prev + 1) up++; else if (t === prev - 1) down++; }
      prev = t;
    }
    dir[f] = down > up ? -1 : 1;
  }
  // states 0..N-1 = "model page k+1"; N..2N-1 = "extra sheet after model page k+1"
  const S = 2 * N, n = seq.length;
  if (!n) return { booklets: [], loose: [], blank: blank.map((p) => p.key) };
  const trans = (a, b, d) => {          // a, b: model page numbers 1..N; cost of b right after a
    if (d > 0) return b > a ? SKIP * (b - a - 1) : SKIP * (N - a) + SKIP * (b - 1);
    return b < a ? SKIP * (a - b - 1) : SKIP * (a - 1) + SKIP * (N - b);
  };
  // states N.. = "extra sheet (or blank back) after model page k+1": keeps the position
  const emit = (p, s) => s < N ? EMIT(Math.max(p.scores[0][s], p.scores[1][s])) : p.ink < BLANK_INK ? EMIT_BLANK : EMIT_EXTRA;
  let V = new Float64Array(S).fill(-Infinity);
  const back = [];
  const d0 = dir[seq[0].file];
  for (let s = 0; s < N; s++) V[s] = emit(seq[0], s) - (d0 > 0 ? SKIP * s : SKIP * (N - 1 - s));
  if (seq[0].ink < BLANK_INK) V[N + (d0 > 0 ? N - 1 : 0)] = EMIT_BLANK;   // a blank before the first booklet
  for (let i = 1; i < n; i++) {
    const d = dir[seq[i].file], W = new Float64Array(S).fill(-Infinity), B = new Int16Array(S);
    for (let s = 0; s < S; s++) {
      const e = emit(seq[i], s);
      for (let r = 0; r < S; r++) {
        if (V[r] === -Infinity) continue;
        const a = (r % N) + 1;                       // last model page placed (also for an extra)
        let c;
        if (s < N) c = trans(a, s + 1, d);
        else c = (s - N) === (r % N) ? 1 : Infinity; // an extra keeps the booklet position
        const v = V[r] - c + e;
        if (v > W[s]) { W[s] = v; B[s] = r; }
      }
    }
    V = W; back.push(B);
  }
  // the last booklet also pays for the pages it would be missing
  const dl = dir[seq[n - 1].file];
  for (let k = 0; k < S; k++) { const a = (k % N) + 1; V[k] -= dl > 0 ? SKIP * (N - a) : SKIP * (a - 1); }
  let s = 0; for (let k = 1; k < S; k++) if (V[k] > V[s]) s = k;
  const path = new Array(n); path[n - 1] = s;
  for (let i = n - 1; i > 0; i--) { s = back[i - 1][s]; path[i - 1] = s; }

  const booklets = [], loose = [], lastFlip = {};
  let cur = null, last = null;
  for (let i = 0; i < n; i++) {
    const p = seq[i], st = path[i], d = dir[p.file];
    if (st >= N) { if (p.ink < BLANK_INK) blank.push(p); else if (cur) cur.extras.push(p.key); else loose.push(p.key); continue; }
    const t = st + 1;
    if (!cur || cur.pages[t] !== undefined || (last !== null && (d > 0 ? t <= last : t >= last))) {
      cur = { pages: {}, flips: {}, inferred: [], extras: [] }; booklets.push(cur);
    }
    const sc = Math.max(p.scores[0][st], p.scores[1][st]);
    cur.pages[t] = p.key;
    if (sc >= 25) { cur.flips[t] = p.scores[1][st] > p.scores[0][st]; lastFlip[p.file] = cur.flips[t]; }
    else { cur.inferred.push(t); cur.flips[t] = null; }       // no evidence: oriented like its neighbours below
    last = t;
  }
  const fileOf = Object.fromEntries(seq.map((p) => [p.key, p]));
  for (const b of booklets) {
    b.missing = [];
    for (let k = 1; k <= N; k++) if (b.pages[k] === undefined) b.missing.push(k);
    // pages placed by position only take the orientation of the booklet's identified pages
    const known = Object.values(b.flips).filter((f) => f !== null);
    const maj = known.length ? known.filter(Boolean).length * 2 >= known.length : null;
    for (const t of b.inferred) {
      const p = fileOf[b.pages[t]];
      b.flips[t] = maj !== null ? maj : (lastFlip[p.file] ?? (p.scores[1][t - 1] > p.scores[0][t - 1]));
    }
  }
  return { booklets, loose, blank: blank.map((p) => p.key) };
}

// ---------------------------------------------------------------- identity
// Hungarian algorithm (minimum cost), rows <= cols. Returns col index per row.
export function hungarian(cost) {
  const n = cost.length, m = cost[0].length, INF = 1e18;
  const u = new Float64Array(n + 1), v = new Float64Array(m + 1), p = new Int32Array(m + 1), way = new Int32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    p[0] = i; let j0 = 0;
    const minv = new Float64Array(m + 1).fill(INF), used = new Uint8Array(m + 1);
    do {
      used[j0] = 1; const i0 = p[j0]; let delta = INF, j1 = 0;
      for (let j = 1; j <= m; j++) if (!used[j]) {
        const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      for (let j = 0; j <= m; j++) if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta;
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
  }
  const res = new Array(n).fill(-1);
  for (let j = 1; j <= m; j++) if (p[j]) res[p[j] - 1] = j - 1;
  return res;
}

// Each box: log p(digit). A box can be badly written whatever the classifier says, so
// p is floored at 0.002 (one bad box costs ≈ -6.2, still above MIN_LL); a blank box gives
// no information (log 0.1 for every candidate). No "worst box" cap: two students whose
// matrículas differ in ONE digit (frequent: numbers are sequential) must be separable by
// that digit alone.
const LOG_FLOOR = Math.log(0.002), LOG_BLANK = Math.log(0.1);
export function matLogLik(digits, mat) {
  let s = 0;
  for (let k = 0; k < digits.length; k++) {
    const p = digits[k].p;
    s += p ? Math.max(LOG_FLOOR, Math.log(Math.max(1e-12, p[+mat[k]]))) : LOG_BLANK;
  }
  return s;
}
export const reading = (digits) => digits.map((d) => d.p ? d.p.indexOf(Math.max(...d.p)) : "_").join("");

// booklets: [{id, digits: [{p}]|null}], roster: [{matricula, ...}], eligible: Set|null.
// -> {id: {matricula|null, ambiguous: bool, reasons: [], top: [{matricula, ll}], reading}}
// Calibrated on the MNIST test set rendered as boxes: for two candidates that differ in one
// digit, a 100x margin decides automatically 92% of the time with 1e-5 wrong decisions;
// the remaining 8% go to the queue. Real handwriting is worse than MNIST: the first exam
// runs in shadow mode (every identity confirmed by a person) to measure it.
export const MARGIN = Math.log(100);    // best must be 100x likelier than the runner-up
export const MIN_LL = -12;              // and plausible in itself (at most ~one bad box)
export function assign(booklets, roster, eligible) {
  const cand = roster.filter((r) => r.matricula && r.matricula.length === 10);
  const withDigits = booklets.filter((b) => b.digits && b.digits.length === 10);
  const out = {};
  for (const b of booklets) if (!withDigits.includes(b)) {
    out[b.id] = { matricula: null, ambiguous: true, reasons: ["matrícula não lida"], top: [], reading: "" };
  }
  if (!withDigits.length || !cand.length) return out;
  const LL = withDigits.map((b) => cand.map((c) => matLogLik(b.digits, c.matricula)));
  // more booklets than students cannot all be matched: pad with "nobody" columns
  const cols = Math.max(cand.length, withDigits.length);
  const cost = LL.map((row) => { const r = row.map((x) => -x); while (r.length < cols) r.push(1e6); return r; });
  const sol = hungarian(cost);
  withDigits.forEach((b, i) => {
    const order = cand.map((c, j) => ({ matricula: c.matricula, ll: LL[i][j] })).sort((x, y) => y.ll - x.ll);
    const j = sol[i], reasons = [];
    const got = j >= 0 && j < cand.length ? cand[j].matricula : null;
    const ll = got ? LL[i][j] : -Infinity;
    const runner = order.find((o) => o.matricula !== got);
    const blanks = b.digits.filter((d) => !d.p).length;
    if (!got) reasons.push("nenhum aluno compatível");
    else {
      if (order[0].matricula !== got) reasons.push("conflito: outro caderno parece ser do mesmo aluno");
      if (runner && ll - runner.ll < MARGIN) reasons.push("leitura parecida com outra matrícula");
      if (ll < MIN_LL) reasons.push("leitura pouco confiável");
      if (blanks >= 3) reasons.push("caixas vazias");
      if (eligible && !eligible.has(got)) reasons.push("aluno fora da lista de quem pode fazer esta prova");
    }
    out[b.id] = { matricula: got, ambiguous: reasons.length > 0, reasons, reading: reading(b.digits),
                  top: order.slice(0, 3).map((o) => ({ matricula: o.matricula, ll: Math.round(o.ll * 10) / 10 })) };
  });
  return out;
}

// ---------------------------------------------------------------- model PDF
// Regions of the name and matrícula fields on the cover, proposed from the labels
// printed in the clean PDF ("Estudante:" / "Nome:", "Matrícula:"); fractions of the page.
// The teacher can redraw them.
export async function proposeRegions(page) {
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const its = tc.items.filter((i) => i.str && i.str.trim()).map((i) => ({
    s: i.str.trim(), x: i.transform[4] / vp.width, y: 1 - i.transform[5] / vp.height,
    h: Math.abs(i.transform[3]) / vp.height,
  }));
  const mat = its.find((i) => /^matr[íi]cula/i.test(i.s));
  const nom = its.find((i) => /^(estudante|nome|aluno|aluna)\b/i.test(i.s));
  const band = (lab) => ({ y: Math.max(0, lab.y - lab.h - 0.008), h: 0.052 });
  const out = {};
  if (mat) out.matricula = { x: Math.max(0, mat.x - 0.008), ...band(mat), w: Math.min(0.97, 0.955 - mat.x + 0.008) };
  if (nom) {
    const right = mat && Math.abs(mat.y - nom.y) < 0.02 && mat.x > nom.x ? mat.x - 0.012 : 0.955;
    out.nome = { x: Math.max(0, nom.x - 0.008), ...band(nom), w: right - nom.x + 0.008 };
  }
  return out;
}
