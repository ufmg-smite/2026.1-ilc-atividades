// ============================================================
//  preparo.html — aba "Presença" (ES module, loaded on first use).
//  The scanned "Lista para Assinaturas" sheets, as this semester (pipeline/attendance.py):
//    1. Envio: batches of several days, in any order. Each sheet is read HERE, in the
//       browser (presenca-worker.js): orientation, printed matrículas, ink in each
//       "Assinatura" box. Only numbers + the straightened page image (private bucket,
//       teachers only) are sent. A new class day starts when a list page repeats.
//    2. Datas: the handwritten date of each sheet is read by the local AI (ia-local.js,
//       like correcao.html). A day gets its date automatically only when the reads agree
//       and nothing contradicts them; everything else waits in the queue, with a suggestion
//       (the read date, or the day whose in-class activity matches who signed).
//    3. Linhas: printed rows whose matrícula could not be read digit by digit.
//    4. Revisão: only "?" and "F" of students near the 25% limit, with the row image.
//    5. Resultado: presence per class, CSV.
//  Rules: presenca-logic.js.
// ============================================================
import * as L from "./presenca-logic.js";

let C = null;
let DATA = null, R = null, DAYS = [], GRID = null, GEN = 0, VIEW = "envio", BUSY = false, STOP = false;
let POOL = null, E = null, PDFJS = null;
const URLS = {}, IMGS = {};
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const say = (id, t, cls) => { const e = $(id); if (e) { e.className = "msg " + (cls || ""); e.innerHTML = t || ""; } };
const year = () => Number(String(C.sem() || "").slice(0, 4)) || new Date().getFullYear();
const nomeOf = (m) => R?.by.get(m)?.nome || m;
const DPI = 150;
const DATE_PROMPT = "Esta imagem é o cabeçalho de uma lista de presença universitária, acima da tabela de assinaturas. " +
  "Há uma data escrita À MÃO em algum lugar (por exemplo ao lado de 'Data:')? Ignore a data impressa de 'Emissão'. " +
  "Responda APENAS no formato DD/MM, ou NENHUMA se não houver data escrita à mão.";

function toB64(u8) { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); }
const blobB64 = async (b) => toB64(new Uint8Array(await b.arrayBuffer()));
async function sha16(bytes) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...h.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function pdfjs() {
  if (!PDFJS) {
    PDFJS = await import("./lib/pdfjs/pdf.min.mjs");
    PDFJS.GlobalWorkerOptions.workerSrc = new URL("./lib/pdfjs/pdf.worker.min.mjs", location.href).href;
  }
  return PDFJS;
}
function emissions(roster = C.roster()) {   // "Emissão" dates of the imported lists
  const s = new Set();
  for (const r of roster || []) {
    const m = String(r.source || "").match(/(\d{2})\/(\d{2})\/(\d{4})/);
    if (m) s.add(`${m[3]}-${m[2]}-${m[1]}`);
  }
  return s;
}

export function init(ctx) {
  C = ctx;
  C.root.innerHTML = `
  <div class="card">
    <h2>Presença</h2>
    <p class="sub">Listas de assinatura escaneadas. Cada folha é lida aqui no navegador; vão para o servidor só os números
      e a imagem endireitada da folha (bucket privado, só docentes). Uma falta só é marcada quando a caixa de assinatura
      está claramente vazia; na dúvida fica “?”. Quem enviou a atividade em aula ou fez prova no dia nunca recebe falta.</p>
    <div class="pnav" id="prNav">
      <button data-v="envio">Envio</button><button data-v="datas">Datas</button><button data-v="linhas">Linhas</button>
      <button data-v="revisao">Revisão</button><button data-v="resultado">Resultado</button>
    </div>
    <div id="prMsg" class="msg"></div>
  </div>
  <div id="prPane"></div>
  <style>
    .pnav { display:flex; gap:6px; flex-wrap:wrap; margin-top:10px; }
    .pnav button { background:#fff; color:#202124; border:1px solid #dadce0; padding:6px 12px; font-size:13px; }
    .pnav button.on { border-color:#1a73e8; background:#e8f0fe; color:#1a73e8; font-weight:600; }
    .pnav .n { display:inline-block; min-width:18px; padding:0 5px; margin-left:5px; border-radius:9px; background:#fce8e6; color:#c5221f; font-size:11px; font-weight:700; }
    .pnav .n.ok { background:#e6f4ea; color:#137333; }
    .pday { border:1px solid #dadce0; border-radius:8px; padding:12px; margin-top:12px; }
    .pday.pend { border-color:#f9ab00; background:#fffbf0; }
    .psheets { display:flex; flex-direction:column; gap:10px; margin-top:8px; }
    .psheet canvas { max-width:100%; border:1px solid #dadce0; border-radius:4px; background:#fff; display:block; }
    .psheet .cap { font-size:12.5px; color:#5f6368; margin-top:3px; display:flex; gap:10px; flex-wrap:wrap; align-items:center; }
    .psheet select, .pday select, .pday input[type=date] { padding:4px 6px; font-size:13px; }
    .prow { border:1px solid #e0e0e0; border-radius:8px; padding:10px; margin-top:10px; }
    .prow canvas { max-width:100%; border:1px solid #dadce0; border-radius:4px; background:#fff; display:block; margin-top:6px; }
    .pbtns { display:flex; gap:6px; flex-wrap:wrap; margin-top:8px; }
    .pbtns button { padding:5px 10px; font-size:13px; }
    .pbtns button.sec { background:#fff; color:#1a73e8; border:1px solid #dadce0; }
    .pbtns button.on { outline:3px solid #fbbc04; }
    table.pg { border-collapse:collapse; font-size:12px; }
    table.pg th, table.pg td { border:1px solid #eceff1; padding:2px 4px; text-align:center; white-space:nowrap; }
    table.pg td.nm { text-align:left; max-width:260px; overflow:hidden; text-overflow:ellipsis; }
    table.pg th { position:sticky; top:0; background:#f8f9fa; }
    .cP { background:#e6f4ea; } .cF { background:#fad2cf; font-weight:700; } .cQ { background:#fef7e0; } .cD { color:#9aa0a6; }
    .cX { outline:2px solid #1a73e8; outline-offset:-2px; }
    tr.over td.nm { color:#c5221f; font-weight:700; }
    .pstu { margin-top:14px; } .pstu h3 { margin:0; font-size:15px; }
  </style>`;
  C.root.querySelectorAll("#prNav button").forEach((b) => b.addEventListener("click", () => { VIEW = b.dataset.v; render(); }));
}

export async function show() {
  const g = ++GEN;
  if (!C.sem()) { $("prPane").innerHTML = ""; say("prMsg", "Escolha o semestre na aba Turma.", "warn"); return; }
  say("prMsg", "Carregando…");
  const r = await C.api({ action: "presGet", semester: C.sem() });
  if (g !== GEN) return;
  if (!r.ok) { say("prMsg", esc(C.errOf(r)), "err"); return; }
  DATA = r.data; say("prMsg", "");
  recompute();
  render();
}
// For the tab "Notas e arquivo": the attendance grid as the Resultado view shows it, without
// rendering anything. ctx = { api, sem, roster }.
export async function loadGrid(ctx) {
  const r = await ctx.api({ action: "presGet", semester: ctx.sem() });
  if (!r.ok) throw new Error(r.data.message || r.data.error || `Falha (HTTP ${r.status}).`);
  const yr = Number(String(ctx.sem() || "").slice(0, 4)) || new Date().getFullYear();
  const RR = L.rosterIndex(ctx.roster() || []);
  const days = L.dayProposals(r.data, RR, yr, emissions(ctx.roster()));
  return { grid: L.computeGrid(r.data, RR, days), pendingDays: days.filter((d) => d.status === "pendente").length };
}
async function reload() { const v = VIEW; await show(); VIEW = v; }

function recompute() {
  R = L.rosterIndex(C.roster() || []);
  DAYS = L.dayProposals(DATA, R, year(), emissions());
  GRID = L.computeGrid(DATA, R, DAYS);
}
const pendingDays = () => DAYS.filter((d) => d.status === "pendente");
const badRows = () => DATA.sheets.filter((s) => !s.blank).flatMap((s) => s.rows.map((r, idx) => ({ s, r, idx })))
  .filter(({ r }) => !r.m && r.how !== "x");
function reviewCells() {
  const out = [];
  for (const x of GRID.summary) if (x.near) for (const d of GRID.dates) {
    const c = GRID.cells.get(`${x.st.matricula}|${d}`);
    if (c.auto === "F" || c.auto === "?" || c.decided) out.push({ st: x.st, date: d, c, sum: x });
  }
  return out;
}

function render() {
  if (!DATA) return;
  const nP = pendingDays().length, nL = badRows().length, nR = reviewCells().filter((x) => !x.c.decided).length;
  const badge = (n) => `<span class="n ${n ? "" : "ok"}">${n}</span>`;
  const lab = { envio: "Envio", datas: "Datas" + badge(nP), linhas: "Linhas" + badge(nL), revisao: "Revisão" + badge(nR), resultado: "Resultado" };
  C.root.querySelectorAll("#prNav button").forEach((b) => { b.classList.toggle("on", b.dataset.v === VIEW); b.innerHTML = lab[b.dataset.v]; });
  ({ envio: renderEnvio, datas: renderDatas, linhas: renderLinhas, revisao: renderRevisao, resultado: renderResultado })[VIEW]();
}

// ------------------------------------------------------------------ images (teacher's screen only)
let PREF = Promise.resolve();
function prefetch(keys) { PREF = PREF.then(() => sign(keys)).catch(() => {}); }
async function sign(keys) {
  const need = [...new Set(keys)].filter((k) => !URLS[k]);
  for (let i = 0; i < need.length; i += 400) {
    const r = await C.api({ action: "presSign", semester: C.sem(), keys: need.slice(i, i + 400) });
    if (r.ok) Object.assign(URLS, r.data.urls);
  }
}
function img(key) {
  if (!IMGS[key]) IMGS[key] = (async () => {
    await PREF; await sign([key]);
    if (!URLS[key]) throw new Error("imagem indisponível");
    const blob = await (await fetch(URLS[key])).blob();
    return await createImageBitmap(blob);
  })();
  return IMGS[key];
}
// draw part of a sheet into a canvas; box: [x, y, w, h] in page pixels; mark: optional rectangle
async function drawPart(cv, key, box, width, mark) {
  try {
    const im = await img(key);
    const [x, y, w, h] = box.map(Math.round);
    const x0 = Math.max(0, x), y0 = Math.max(0, y), x1 = Math.min(im.width, x + w), y1 = Math.min(im.height, y + h);
    const s = Math.min(1.6, width / (x1 - x0));
    cv.width = Math.round((x1 - x0) * s); cv.height = Math.round((y1 - y0) * s);
    const ctx = cv.getContext("2d");
    ctx.drawImage(im, x0, y0, x1 - x0, y1 - y0, 0, 0, cv.width, cv.height);
    if (mark) { ctx.strokeStyle = "#d93025"; ctx.lineWidth = 3; ctx.strokeRect((mark[0] - x0) * s + 2, (mark[1] - y0) * s, (mark[2]) * s - 4, mark[3] * s); }
  } catch (e) { cv.replaceWith(Object.assign(document.createElement("div"), { className: "mini err", textContent: "Imagem: " + e.message })); }
}
const lazy = new IntersectionObserver((ents) => {
  for (const e of ents) if (e.isIntersecting) { lazy.unobserve(e.target); e.target._draw && e.target._draw(); }
}, { rootMargin: "400px" });
function lazyCanvas(draw) { const c = document.createElement("canvas"); c.width = 10; c.height = 10; c._draw = () => draw(c); lazy.observe(c); return c; }
function rowBox(s, r, k = 0.6) {
  const g = s.geom || {}, h = r.y1 - r.y0, m = k * h;
  return [0, r.y0 - m, g.ex ? g.ex + 10 : g.iw, h + 2 * m];
}

// ------------------------------------------------------------------ 1. envio
function renderEnvio() {
  const sh = DATA.sheets, read = sh.filter((s) => !s.blank), blank = sh.length - read.length;
  const files = new Set(sh.map((s) => s.file_name));
  $("prPane").innerHTML = `<div class="card">
    <h3>Enviar listas escaneadas</h3>
    <p class="sub">PDFs (ou fotos) com as folhas de vários dias, em qualquer ordem; versos em branco são ignorados.
      Quando possível, escreva a data em cada folha (ao lado de “Data:”). Antes, importe as listas oficiais na aba Turma:
      as matrículas impressas são conferidas com elas.</p>
    <div class="row"><input type="file" id="prFiles" multiple accept=".pdf,application/pdf,image/*">
      <button id="prGo">Ler e enviar</button><button id="prStop" class="sec hidden">Parar</button>
      <label class="mini"><input type="checkbox" id="prRe"> ler de novo folhas já enviadas (perde as identificações feitas à mão nelas)</label></div>
    <div class="bar hidden" id="prBar"><div></div></div>
    <div id="prUp" class="msg"></div>
    <p class="mini" style="margin-top:10px">Já enviadas: ${read.length} folhas lidas${blank ? `, ${blank} em branco/ilegíveis` : ""}, de ${files.size} arquivo(s);
      ${DAYS.length} dia(s) de aula (${DAYS.filter((d) => d.status !== "pendente").length} com data, ${pendingDays().length} na fila).</p>
    ${read.some((s) => s.geom?.unreadable) ? `<p class="mini warn">Folhas sem matrículas legíveis: ${esc(read.filter((s) => s.geom?.unreadable).map((s) => `${s.file_name} p.${s.page_no}`).join(", "))} (veja em Linhas).</p>` : ""}
  </div>`;
  $("prGo").addEventListener("click", () => upload([...$("prFiles").files]));
  $("prStop").addEventListener("click", () => { STOP = true; });
}

async function upload(files) {
  if (BUSY || !files.length) return;
  if (!R.ten.length) { say("prUp", "A turma deste semestre está vazia: importe as listas oficiais na aba Turma primeiro.", "err"); return; }
  BUSY = true; STOP = false;
  $("prGo").disabled = true; $("prStop").classList.remove("hidden"); $("prBar").classList.remove("hidden");
  const bar = $("prBar").firstElementChild;
  try {
    E = E || await import("./exam-engine.js");
    POOL = POOL || new E.Pool(new URL("./presenca-worker.js", location.href).href);
    const P = await pdfjs();
    const have = new Set(DATA.sheets.map((s) => s.key)), reread = $("prRe").checked;
    const old = new Map(DATA.sheets.map((s) => [s.key, s]));
    const batch = "b" + Date.now().toString(36);
    const jobs = [];
    for (const f of files) {
      const bytes = new Uint8Array(await f.arrayBuffer()), h = await sha16(bytes);
      if (/\.pdf$/i.test(f.name) || f.type === "application/pdf") {
        const doc = await P.getDocument({ data: bytes, isEvalSupported: false }).promise;
        for (let p = 1; p <= doc.numPages; p++) {
          const key = `${h}-${p}`;
          if (have.has(key) && !reread) continue;
          jobs.push({ key, file: f.name, page: p, render: async () => E.renderPage(await doc.getPage(p), DPI) });
        }
      } else {
        const key = `${h}-1`;
        if (have.has(key) && !reread) continue;
        jobs.push({ key, file: f.name, page: 1, render: async () => {
          const bm = await createImageBitmap(new Blob([bytes]));
          const s = 1240 / bm.width, c = new OffscreenCanvas(1240, Math.round(bm.height * s)), ctx = c.getContext("2d");
          ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height); ctx.drawImage(bm, 0, 0, c.width, c.height);
          const d = ctx.getImageData(0, 0, c.width, c.height);
          return { w: d.width, h: d.height, rgba: d.data.buffer };
        } });
      }
    }
    if (!jobs.length) { say("prUp", "Nada novo: todas as folhas desses arquivos já foram enviadas.", "warn"); return; }
    jobs.forEach((j, i) => (j.seq = i));
    const out = new Array(jobs.length);
    let done = 0, next = 0, fail = 0;
    async function lane(i) {
      while (next < jobs.length && !STOP) {
        const j = jobs[next++];
        try {
          const im = await j.render();
          const r = await POOL.call(i, { cmd: "sheet", ...im }, [im.rgba]);
          if (!r.ok) throw new Error(r.error);
          out[j.seq] = await toSheet(j, r, batch, old.get(j.key));
        } catch (e) { fail++; console.error(e); }
        done++; bar.style.width = `${Math.round(100 * done / jobs.length)}%`;
        say("prUp", `Lendo… ${done}/${jobs.length} folhas${fail ? ` (${fail} com erro)` : ""}`);
      }
    }
    await Promise.all(POOL.ws.map((_, i) => lane(i)));
    const list = out.filter(Boolean);
    const groups = L.groupBatch(list.filter((s) => !s.grp), batch);
    for (const s of list) if (!s.grp && groups[s.key]) s.grp = groups[s.key];
    for (let i = 0; i < list.length; i += 25) {
      const r = await C.api({ action: "presSaveSheets", semester: C.sem(), sheets: list.slice(i, i + 25) });
      if (!r.ok) throw new Error(C.errOf(r));
    }
    const nb = list.filter((s) => s.blank).length, nu = list.reduce((a, s) => a + s.rows.filter((r) => !r.m).length, 0);
    await reload();
    say("prUp", `✓ ${list.length - nb} folhas lidas e enviadas${nb ? `, ${nb} em branco` : ""}${STOP ? " (interrompido)" : ""}${fail ? `; ${fail} com erro (tente de novo)` : ""}.` +
      (nu ? ` ${nu} linha(s) sem matrícula identificada (aba Linhas).` : "") + " Agora confira as datas.", fail ? "warn" : "ok");
  } catch (e) {
    say("prUp", "Falha: " + esc(e.message), "err");
  } finally {
    BUSY = false;
    if ($("prGo")) { $("prGo").disabled = false; $("prStop").classList.add("hidden"); }
  }
}

async function toSheet(j, r, batch, prev) {
  const base = { key: j.key, file_name: j.file, page_no: j.page, batch: prev ? prev.batch : batch, seq: prev ? prev.seq : j.seq,
                 grp: prev ? prev.grp : null };
  if (r.blank) return { ...base, blank: true, rows: [], geom: null, turma: null, image: false };
  const dec = r.rows.map((x) => L.decodeRow(x.S, R));
  const ids = L.resolveSheet(dec, R);
  const rows = r.rows.map((x, i) => ({ y: x.y, h: x.h, y0: x.y0, y1: x.y1, dl: x.dl, ic: x.ic, cc: x.cc, icw: x.icw, ccw: x.ccw,
                                       m: ids[i], how: ids[i] ? "auto" : null, raw: dec[i].raw, top: dec[i].top }));
  let image = false;
  if (r.image) {
    const up = await C.api({ action: "presUpload", semester: C.sem(), key: j.key, dataBase64: await blobB64(r.image) });
    if (!up.ok) throw new Error(C.errOf(up));
    image = true; delete IMGS[j.key]; delete URLS[j.key];
  }
  const geom = { flip: !!r.flip, angle: r.angle, X0: r.X0, W: r.W, sx: r.sx, ex: r.ex, top: r.top, med: r.med, iw: r.iw, ih: r.ih,
                 unreadable: !!r.unreadable };
  return { ...base, blank: false, rows, geom, turma: L.sheetTurma(rows, R), image };
}

// ------------------------------------------------------------------ 2. datas
function dayLabel(g) {
  return g.date ? L.br(g.date) : `dia sem data (${g.grp})`;
}
function renderDatas() {
  const pend = pendingDays(), done = DAYS.filter((d) => d.status !== "pendente");
  const noRead = DATA.sheets.filter((s) => !s.blank && s.grp && s.image_path && s.date_read == null);
  $("prPane").innerHTML = `<div class="card">
    <h3>Datas dos dias de aula</h3>
    <p class="sub">Um dia recebe a data sozinho quando as datas escritas nas folhas (lidas pela IA local) concordam e nada as
      contradiz. Os demais ficam aqui: confira o cabeçalho das folhas e confirme a data. Uma folha no dia errado pode ser
      movida para outro dia.</p>
    <div class="row"><button id="prVlm" ${noRead.length ? "" : "disabled"}>Ler as datas com a IA local (${noRead.length} folha(s))</button>
      <button id="prVlmStop" class="sec hidden">Parar</button>
      <span class="mini">Usa o servidor e o modelo de visão configurados na página de correção (IA local).</span></div>
    <div id="prVm" class="msg"></div>
    <h3 style="margin-top:14px">Na fila (${pend.length})</h3>
    <div id="prPend">${pend.length ? "" : `<p class="mini">Nenhum dia pendente.</p>`}</div>
    <h3 style="margin-top:18px">Com data (${done.length})</h3>
    <table class="t"><tr><th>Data</th><th>Como</th><th>Folhas</th><th>Turmas</th><th>Datas lidas</th><th></th></tr>
      ${done.map((g) => `<tr><td>${L.br(g.date)}</td><td>${g.status === "auto" ? "automática" : `confirmada${g.examRun ? " · prova " + esc(g.examRun) : ""}`}</td>
        <td class="num">${g.sheets.length}</td><td>${esc([...new Set(g.sheets.map((s) => s.turma).filter(Boolean))].sort().join(", "))}</td>
        <td class="num">${esc(g.reads.map(L.br).join(", "))}</td><td><button class="sec" data-open="${esc(g.grp)}">abrir</button></td></tr>`).join("")}
    </table>
    <div id="prOpen"></div>
  </div>`;
  prefetch(pend.flatMap((g) => g.sheets.map((s) => s.key)));
  for (const g of pend) $("prPend").appendChild(dayCard(g));
  $("prPane").querySelectorAll("[data-open]").forEach((b) => b.addEventListener("click", () => {
    const g = DAYS.find((d) => d.grp === b.dataset.open); $("prOpen").replaceChildren(dayCard(g)); $("prOpen").scrollIntoView({ behavior: "smooth" });
  }));
  $("prVlm").addEventListener("click", () => readDates(noRead));
  $("prVlmStop").addEventListener("click", () => { STOP = true; });
}

function dayCard(g) {
  const el = document.createElement("div");
  el.className = "pday" + (g.status === "pendente" ? " pend" : "");
  const sug = g.date || g.suggestion || "";
  const ev = g.evidence.slice(0, 3).map((e) => `${L.br(e.date)} (${esc(e.label)}; φ ${String(e.phi).replace(".", ",")})`).join(" · ");
  const exams = DATA.exams || [];
  const run = g.examRun || g.examSuggest || "";
  el.innerHTML = `<div><b>${esc(dayLabel(g))}</b> · ${g.sheets.length} folha(s)
      ${g.why ? `<div class="mini warn">${esc(g.why)}</div>` : ""}
      ${ev ? `<div class="mini">Quem assinou combina com quem enviou atividade em aula em: ${ev}</div>` : ""}</div>
    <div class="psheets"></div>
    <div class="row" style="margin-top:10px">
      <label>Data: <input type="date" class="dt" value="${esc(sug)}"></label>
      ${exams.length ? `<label>Prova feita neste dia: <select class="ex"><option value="">nenhuma</option>
        ${exams.map((e) => `<option value="${esc(e.run)}" ${e.run === run ? "selected" : ""}>${esc(e.title)}${e.run === g.examSuggest && !g.examRun ? " (sugerida)" : ""}</option>`).join("")}</select></label>` : ""}
      <button class="ok">Confirmar</button>
      ${g.status !== "pendente" ? `<button class="sec back">Voltar para a fila</button>` : ""}
      <span class="msg dm"></span>
    </div>`;
  const box = el.querySelector(".psheets");
  const others = DAYS.filter((d) => d.grp !== g.grp);
  for (const s of g.sheets) {
    const w = document.createElement("div"); w.className = "psheet";
    const top = Math.max(60, s.geom?.top || 200);
    w.appendChild(lazyCanvas((c) => drawPart(c, s.key, [0, 0, s.geom?.iw || 1240, top + 6], 900)));
    const cap = document.createElement("div"); cap.className = "cap";
    cap.innerHTML = `<span>${esc(s.file_name)} p.${s.page_no} · turma ${esc(s.turma || "?")} · data lida: <b>${esc(s.date_read ?? "—")}</b></span>
      <label>mover para <select><option value="">—</option>${others.map((d) => `<option value="${esc(d.grp)}">${esc(dayLabel(d))}</option>`).join("")}
        <option value="__new">um dia novo</option></select></label>`;
    cap.querySelector("select").addEventListener("change", async (e) => {
      const v = e.target.value; if (!v) return;
      const grp = v === "__new" ? `${s.batch}-m${Date.now().toString(36)}` : v;
      const r = await C.api({ action: "presSheetEdit", semester: C.sem(), key: s.key, grp });
      if (!r.ok) { say("prMsg", esc(C.errOf(r)), "err"); return; }
      s.grp = grp; recompute(); render();
    });
    w.appendChild(cap); box.appendChild(w);
  }
  el.querySelector(".ok").addEventListener("click", async () => {
    const date = el.querySelector(".dt").value;
    if (!date) { el.querySelector(".dm").textContent = "Escolha a data."; return; }
    const r = await C.api({ action: "presSetDay", semester: C.sem(), grp: g.grp, date, examRun: el.querySelector(".ex")?.value || null });
    if (!r.ok) { el.querySelector(".dm").textContent = C.errOf(r); return; }
    upsertDay(g.grp, { date, status: "confirmado", exam_run: el.querySelector(".ex")?.value || null });
    recompute(); render();
  });
  el.querySelector(".back")?.addEventListener("click", async () => {
    const r = await C.api({ action: "presSetDay", semester: C.sem(), grp: g.grp, date: null });
    if (!r.ok) { el.querySelector(".dm").textContent = C.errOf(r); return; }
    upsertDay(g.grp, { date: null, status: "pendente", exam_run: null });
    recompute(); render();
  });
  return el;
}
function upsertDay(grp, v) {
  const d = DATA.days.find((x) => x.grp === grp);
  if (d) Object.assign(d, v); else DATA.days.push({ grp, ...v });
}

async function readDates(sheets) {
  if (BUSY || !sheets.length) return;
  if (!window.IALocal) {
    await new Promise((ok, ko) => { const s = document.createElement("script"); s.src = "ia-local.js"; s.onload = ok; s.onerror = () => ko(new Error("ia-local.js")); document.head.appendChild(s); })
      .catch((e) => say("prVm", "Falha ao carregar " + e.message, "err"));
    if (!window.IALocal) return;
  }
  const cfg = IALocal.load(), model = cfg.visionModel;
  prefetch(sheets.map((s) => s.key));
  let msg = "", cls = "ok";
  BUSY = true; STOP = false; $("prVlm").disabled = true; $("prVlmStop").classList.remove("hidden");
  let n = 0;
  try {
    for (const s of sheets) {
      if (STOP) break;
      const im = await img(s.key);
      const top = Math.max(60, s.geom?.top || 200);
      const c = new OffscreenCanvas(im.width, top), ctx = c.getContext("2d");
      ctx.drawImage(im, 0, 0, im.width, top, 0, 0, im.width, top);
      const b64 = await blobB64(await c.convertToBlob({ type: "image/webp", quality: 0.8 }));
      const r = await IALocal.chat(cfg, model, [{ role: "user", content: DATE_PROMPT }], { images: [b64], numPredict: 24, think: false });
      const read = String(r.text || "").trim().slice(0, 40) || "NENHUMA";
      const up = await C.api({ action: "presSheetEdit", semester: C.sem(), key: s.key, dateRead: read });
      if (!up.ok) throw new Error(C.errOf(up));
      s.date_read = read; n++;
      say("prVm", `Lendo datas… ${n}/${sheets.length} (última: ${esc(read)})`);
      await new Promise((ok) => setTimeout(ok, 1000 * (cfg.pause || 0)));
      if (cfg.batch && n % cfg.batch === 0 && n < sheets.length) {
        say("prVm", `Pausa de ${cfg.rest} s para o computador descansar… (${n}/${sheets.length})`);
        await IALocal.unload(cfg, model);
        await new Promise((ok) => setTimeout(ok, 1000 * (cfg.rest || 0)));
      }
    }
    await IALocal.unload(cfg, model);
    msg = `✓ ${n} data(s) lida(s)${STOP ? " (interrompido)" : ""}.`;
  } catch (e) {
    msg = `Falha na IA local (${esc(model)}): ${esc(e.message)}. Confira o servidor em correcao.html → IA local.`; cls = "err";
  } finally {
    BUSY = false; recompute(); render(); say("prVm", msg, cls);
  }
}

// ------------------------------------------------------------------ 3. linhas
function renderLinhas() {
  const bad = badRows(), unread = DATA.sheets.filter((s) => !s.blank && s.geom?.unreadable);
  $("prPane").innerHTML = `<div class="card">
    <h3>Linhas sem matrícula identificada (${bad.length})</h3>
    <p class="sub">A matrícula impressa só é atribuída a um aluno quando todos os dígitos conferem. Escolha o aluno desta
      linha, ou “não é da turma”.</p>
    <div id="prBad">${bad.length ? "" : `<p class="mini">Nenhuma.</p>`}</div>
    ${unread.length ? `<h3 style="margin-top:16px">Folhas sem matrículas legíveis (${unread.length})</h3>
      <p class="sub">Não entram na presença. Se for uma lista, escaneie de novo e envie.</p><div id="prUnread"></div>` : ""}
  </div>`;
  const opts = (turma) => {
    const all = [...R.by.values()].sort((a, b) => (a.turma === turma ? 0 : 1) - (b.turma === turma ? 0 : 1) || a.nome.localeCompare(b.nome, "pt-BR"));
    return all.map((r) => `<option value="${esc(r.matricula)}">${esc(r.nome)} · ${esc(r.matricula)} · ${esc(r.turma)}</option>`).join("");
  };
  prefetch([...bad.map((x) => x.s.key), ...unread.map((s) => s.key)]);
  for (const { s, r, idx } of bad) {
    const el = document.createElement("div"); el.className = "prow";
    el.innerHTML = `<div class="mini">${esc(s.file_name)} p.${s.page_no} · turma ${esc(s.turma || "?")} · linha ${idx + 1} · lido: <span class="dig">${esc(r.raw)}</span></div>`;
    el.appendChild(lazyCanvas((c) => drawPart(c, s.key, rowBox(s, r), 1000, [0, r.y0, (s.geom?.ex || 1200) + 10, r.y1 - r.y0])));
    const b = document.createElement("div"); b.className = "pbtns";
    b.innerHTML = r.top.map(([m]) => R.by.has(m) ? `<button class="sec" data-m="${esc(m)}">${esc(nomeOf(m))} · ${esc(m)}</button>` : "").join("") +
      `<select><option value="">outro aluno…</option>${opts(s.turma)}</select><button class="sec" data-m="x">não é da turma / ignorar</button>`;
    const set = async (m) => {
      const res = await C.api({ action: "presSheetEdit", semester: C.sem(), key: s.key, row: idx, matricula: m });
      if (!res.ok) { say("prMsg", esc(C.errOf(res)), "err"); return; }
      r.m = m === "x" ? null : m; r.how = m === "x" ? "x" : "prof"; recompute(); render();
    };
    b.querySelectorAll("button[data-m]").forEach((x) => x.addEventListener("click", () => set(x.dataset.m)));
    b.querySelector("select").addEventListener("change", (e) => e.target.value && set(e.target.value));
    el.appendChild(b); $("prBad").appendChild(el);
  }
  for (const s of unread) {
    const el = document.createElement("div"); el.className = "prow";
    el.innerHTML = `<div class="mini">${esc(s.file_name)} p.${s.page_no}</div>`;
    el.appendChild(lazyCanvas((c) => drawPart(c, s.key, [0, 0, s.geom?.iw || 1240, s.geom?.ih || 1754], 500)));
    $("prUnread").appendChild(el);
  }
}

// ------------------------------------------------------------------ 4. revisão
function renderRevisao() {
  const cells = reviewCells(), showDone = $("prDone")?.checked || false;
  const list = cells.filter((x) => showDone || !x.c.decided);
  const pend = pendingDays().length;
  $("prPane").innerHTML = `<div class="card">
    <h3>Revisão: “?” e faltas de quem está perto do limite</h3>
    <p class="sub">Só os alunos com faltas + dúvidas acima de 25% dos dias em que constam na lista. Para cada caso, a linha
      do aluno (contornada em vermelho) com as vizinhas.</p>
    ${pend ? `<p class="mini warn">${pend} dia(s) ainda sem data (aba Datas): não entram na conta.</p>` : ""}
    <label class="mini"><input type="checkbox" id="prDone" ${showDone ? "checked" : ""}> mostrar também os já decididos</label>
    <div id="prRev">${list.length ? "" : `<p class="mini">Nada a revisar.</p>`}</div>
  </div>`;
  $("prDone").addEventListener("change", renderRevisao);
  prefetch(list.map((x) => x.c.key).filter(Boolean));
  let cur = null, box = null;
  for (const x of list) {
    if (cur !== x.st.matricula) {
      cur = x.st.matricula;
      box = document.createElement("div"); box.className = "pstu";
      box.innerHTML = `<h3>${esc(x.st.nome)} <span class="mini">${esc(x.st.matricula)} · ${esc(x.st.turma)} · ${x.sum.F} falta(s), ${x.sum.Q} “?” em ${x.sum.counted} dia(s)</span></h3>`;
      $("prRev").appendChild(box);
    }
    box.appendChild(reviewCard(x));
  }
}
function reviewCard({ st, date, c }) {
  const el = document.createElement("div"); el.className = "prow";
  const s = c.key ? DATA.sheets.find((q) => q.key === c.key) : null;
  el.innerHTML = `<div><b>${L.br(date)}</b> · automático: <b>${esc(c.auto)}</b>${c.why ? ` — ${esc(c.why)}` : ""}
    ${c.decided ? `<span class="mini"> · decidido: <b>${esc(c.decided.decision)}</b> (${esc(c.decided.by_email || "")})</span>` : ""}</div>`;
  if (s && !c.approx) {
    const r = s.rows[c.idx];
    el.appendChild(lazyCanvas((cv) => drawPart(cv, s.key, rowBox(s, r), 1000, [0, r.y0, (s.geom?.ex || 1200) + 10, r.y1 - r.y0])));
  } else if (s && c.between) {
    const a = s.rows[c.between[0]], b = s.rows[c.between[1]];
    el.appendChild(Object.assign(document.createElement("div"), { className: "mini", textContent: "Entre as linhas dos vizinhos na lista:" }));
    el.appendChild(lazyCanvas((cv) => drawPart(cv, s.key, [0, a.y0 - 10, (s.geom?.ex || 1200) + 10, b.y1 - a.y0 + 20], 1000)));
  } else if (s) {
    const r = s.rows[c.idx];
    el.appendChild(Object.assign(document.createElement("div"), { className: "mini", textContent: "Perto do vizinho na lista:" }));
    el.appendChild(lazyCanvas((cv) => drawPart(cv, s.key, rowBox(s, r, 2.5), 1000)));
  }
  const b = document.createElement("div"); b.className = "pbtns";
  const cur = c.decided?.decision;
  b.innerHTML = [["P", "Presente"], ["F", "Falta"], ["-", "Não consta na lista"], ["?", "Não sei"]]
    .map(([k, t]) => `<button class="${k === "P" ? "" : "sec"} ${cur === k ? "on" : ""}" data-d="${k}">${t}</button>`).join("") +
    (c.decided ? `<button class="sec" data-d="">desfazer</button>` : "");
  b.querySelectorAll("button").forEach((x) => x.addEventListener("click", async () => {
    const d = x.dataset.d || null;
    const r = await C.api({ action: "presDecide", semester: C.sem(), matricula: st.matricula, date, decision: d });
    if (!r.ok) { say("prMsg", esc(C.errOf(r)), "err"); return; }
    DATA.decisions = DATA.decisions.filter((q) => !(q.matricula === st.matricula && q.date === date));
    if (d) DATA.decisions.push({ matricula: st.matricula, date, decision: d, by_email: "você" });
    const y = window.scrollY; recompute(); render(); window.scrollTo(0, y);
  }));
  el.appendChild(b);
  return el;
}

// ------------------------------------------------------------------ 5. resultado
function renderResultado() {
  const G = GRID, pend = pendingDays().length;
  const cls = { P: "cP", F: "cF", "?": "cQ", "-": "cD" };
  $("prPane").innerHTML = `<div class="card">
    <h3>Presença por aula</h3>
    <p class="sub">${G.N} aula(s) com lista. Reprovado por falta: mais de 25% das aulas (mais de ${String(0.25 * G.N).replace(".", ",")} faltas).
      “?” não conta como falta. Contorno azul = decisão de um docente.</p>
    ${pend ? `<p class="mini warn">${pend} dia(s) sem data na fila (aba Datas): ainda não entram aqui.</p>` : ""}
    ${badRows().length ? `<p class="mini warn">${badRows().length} linha(s) sem matrícula identificada (aba Linhas): esses alunos podem estar com “?”.</p>` : ""}
    <div class="row"><button id="prCsv1">Baixar presenca.csv</button><button id="prCsv2" class="sec">Baixar participacao.csv</button>
      <span class="mini">${G.summary.filter((x) => x.over).length} aluno(s) acima de 25% de faltas.</span></div>
    <div class="scroll" style="margin-top:10px;max-height:640px"><table class="pg">
      <tr><th>Aluno</th><th>Turma</th>${G.dates.map((d) => `<th>${L.br(d)}</th>`).join("")}<th>P</th><th>F</th><th>?</th></tr>
      ${G.summary.map((x) => `<tr class="${x.over ? "over" : ""}"><td class="nm" title="${esc(x.st.matricula)}">${esc(x.st.nome)}</td><td>${esc(x.st.turma)}</td>
        ${G.dates.map((d) => { const c = G.cells.get(`${x.st.matricula}|${d}`); return `<td class="${cls[c.mark]}${c.decided ? " cX" : ""}" title="${esc(c.why || "")}">${esc(c.mark)}</td>`; }).join("")}
        <td>${x.P}</td><td>${x.F}</td><td>${x.Q}</td></tr>`).join("")}
    </table></div>
  </div>`;
  $("prCsv1").addEventListener("click", () => csv("presenca.csv",
    [["matricula", "nome", "turma", ...G.dates.map(L.br), "presencas", "faltas", "a_verificar"],
     ...G.summary.map((x) => [x.st.matricula, x.st.nome, x.st.turma, ...G.dates.map((d) => G.cells.get(`${x.st.matricula}|${d}`).mark), x.P, x.F, x.Q])]));
  $("prCsv2").addEventListener("click", () => csv("participacao.csv",
    [["matricula", "nome", "turma", `faltas (${G.N} aulas)`, `acima de 25% (mais de ${0.25 * G.N} faltas)`, "a_verificar", "aulas em que consta"],
     ...G.summary.map((x) => [x.st.matricula, x.st.nome, x.st.turma, x.F, x.over ? "SIM" : "", x.Q, x.counted])]));
}
function csv(name, rows) {
  const q = (v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const blob = new Blob(["﻿" + rows.map((r) => r.map(q).join(",")).join("\n")], { type: "text/csv;charset=utf-8" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: name });
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
