// ============================================================
//  preparo.html — aba "Provas" (ES module, loaded on first use).
//  1. Modelo: PDF limpo da prova -> mapa página -> questão, regiões do nome e da
//     matrícula (propostas a partir dos rótulos do PDF; o docente pode redesenhar).
//  2. Scans: vários PDFs; cada página é analisada NESTE navegador (exam-engine.js +
//     exam-worker.js), enviada já realçada e comprimida; envio retomável.
//  3. Cadernos + identidades: agrupamento automático, leitura das 10 caixas,
//     atribuição um-para-um; só os casos ambíguos (ou todos, no modo sombra) vão
//     para a fila. Folhas soltas / extras / em branco: decididas aqui.
//  4. "Disponibilizar na correção".
// ============================================================
import * as E from "./exam-engine.js";

let C = null;                      // context from preparo.html: api, errOf, esc, pl, sem(), roster(), root
let EXAMS = [], EX = null, FORM = null;
let PDFJS = null, MODEL = { run: null, doc: null };
let POOL = null, POOL_RUN = null;
const URLS = {};                   // signed URL cache: path -> {url, t}
let QI = 0, SEL = null, OPEN_BK = null, RUNNING = false, STOP = false;

const $ = (id) => document.getElementById(id);
const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const slug = (s) => norm(s).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
function toB64(u8) { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); }
const blobB64 = async (b) => toB64(new Uint8Array(await b.arrayBuffer()));
const say = (id, t, cls) => { const e = $(id); if (e) { e.className = "msg " + (cls || ""); e.textContent = t || ""; } };

async function pdfjs() {
  if (!PDFJS) {
    PDFJS = await import("./lib/pdfjs/pdf.min.mjs");
    PDFJS.GlobalWorkerOptions.workerSrc = new URL("./lib/pdfjs/pdf.worker.min.mjs", location.href).href;
  }
  return PDFJS;
}
async function urlsFor(paths) {
  const now = Date.now(), need = [...new Set(paths.filter((p) => p && !(URLS[p] && now - URLS[p].t < 12 * 60000)))];
  if (need.length && EX) {
    for (let i = 0; i < need.length; i += 500) {
      const r = await C.api({ action: "signPaths", runId: EX.layout.run_id, paths: need.slice(i, i + 500) });
      if (r.ok) for (const [p, u] of Object.entries(r.data.urls)) URLS[p] = { url: u, t: now };
    }
  }
  const out = {}; for (const p of paths) if (URLS[p]) out[p] = URLS[p].url;
  return out;
}

export function init(ctx) {
  C = ctx;
  C.root.innerHTML = `
  <div class="card" id="pvList"></div>
  <div class="card hidden" id="pvForm"></div>
  <div id="pvExam" class="hidden"></div>`;
  document.addEventListener("keydown", onKey);
}
export async function show() {
  if (RUNNING) return;
  if (FORM) return;
  if (EX) return openExam(EX.layout.run_id);
  await loadList();
}

// ================================================================== list
async function loadList() {
  $("pvForm").classList.add("hidden"); $("pvExam").classList.add("hidden"); $("pvList").classList.remove("hidden");
  const r = await C.api({ action: "listExams" });
  EXAMS = r.ok ? r.data.exams : [];
  const esc = C.esc;
  $("pvList").innerHTML = `<h2>Provas</h2>
    <p class="sub">Cada prova: o PDF limpo (modelo), os scans, os cadernos e as identidades. A correção só aparece para os
      monitores depois de <b>Disponibilizar na correção</b>.</p>
    <div class="row"><button id="pvNew">+ Nova prova</button></div>
    ${r.ok ? "" : `<div class="msg err">${esc(C.errOf(r))}</div>`}
    <table class="t">${EXAMS.length ? `<tr><th>Prova</th><th>ID</th><th>Semestre</th><th>Situação</th><th>Atualizada</th></tr>` +
      EXAMS.map((x) => `<tr class="bkrow" data-run="${esc(x.run_id)}"><td><b>${esc(x.title)}</b></td><td class="num">${esc(x.run_id)}</td>
        <td>${esc(x.semester)}</td><td>${x.released_at ? `<span class="pill">disponível</span>` : `<span class="pill off">oculta</span>`}</td>
        <td class="num">${new Date(x.updated_at).toLocaleString("pt-BR")}</td></tr>`).join("")
      : `<tr><td class="mini">Nenhuma prova preparada aqui ainda.</td></tr>`}</table>`;
  $("pvNew").onclick = () => openForm(null);
  $("pvList").querySelectorAll("tr[data-run]").forEach((tr) => tr.onclick = () => openExam(tr.dataset.run));
}

// ================================================================== model form
// Page -> question proposal from the text layer: "N." at the left margin starts question N;
// a page without it continues the previous one; a page with no numbered question and no
// item "(a)" (the formula sheet) is "não corrigir".
async function proposeMap(doc) {
  const map = [], prompts = {};
  let cur = null;
  for (let i = 1; i <= doc.numPages; i++) {
    const pg = await doc.getPage(i), vp = pg.getViewport({ scale: 1 });
    const its = (await pg.getTextContent()).items.filter((x) => x.str.trim()).map((x) => ({
      s: x.str.trim(), x: x.transform[4] / vp.width, y: 1 - x.transform[5] / vp.height }));
    const starts = its.filter((x) => x.x < 0.12 && /^\d{1,2}\.$/.test(x.s)).sort((a, b) => a.y - b.y);
    const items = its.some((x) => x.x < 0.15 && /^\(?[a-h]\)/.test(x.s));
    if (starts.length) {
      for (const st of starts) {
        const q = "q" + parseInt(st.s, 10);
        if (!prompts[q]) prompts[q] = its.filter((x) => Math.abs(x.y - st.y) < 0.006).sort((a, b) => a.x - b.x)
          .map((x) => x.s).join(" ").replace(/\s+/g, " ").slice(0, 160);
      }
      cur = "q" + parseInt(starts[0].s, 10);
      map.push(cur);
      cur = "q" + parseInt(starts[starts.length - 1].s, 10);
    } else if (!items && i > 1) map.push(null);
    else map.push(cur || "q1");
  }
  return { map, prompts };
}

async function openForm(existing) {
  if (RUNNING) return;
  const esc = C.esc;
  FORM = existing ? {
    runId: existing.layout.run_id, title: existing.run?.title || existing.layout.run_id, semester: existing.layout.semester,
    map: existing.layout.page_map, prompts: Object.fromEntries(existing.questions.map((q) => [q.question_id, q.prompt])),
    regions: existing.layout.regions || {}, eligible: (existing.layout.eligible || []).join("\n"), shadow: existing.layout.shadow,
    released: !!existing.layout.released_at, isNew: false, bytes: null, doc: null, boxes: [],
  } : { runId: "", title: "", semester: C.sem(), map: [], prompts: {}, regions: {}, eligible: "", shadow: true,
        released: false, isNew: true, bytes: null, doc: null, boxes: [], idTouched: false };
  $("pvList").classList.add("hidden"); $("pvExam").classList.add("hidden"); $("pvForm").classList.remove("hidden");
  $("pvForm").innerHTML = `<h2>${FORM.isNew ? "Nova prova" : "Modelo da prova"}</h2>
    <div class="row">
      <label style="flex:2;min-width:220px">Título<br><input id="fTitle" style="width:100%" value="${esc(FORM.title)}" placeholder="DCC638 — Prova 1 (2027.1)"></label>
      <label style="flex:1;min-width:180px">ID<br><input id="fId" style="width:100%" value="${esc(FORM.runId)}" ${FORM.isNew ? "" : "disabled"} placeholder="dcc638-prova1-2027-1"></label>
      <label>Semestre<br><input id="fSem" value="${esc(FORM.semester || "")}" style="width:90px" disabled></label>
    </div>
    <div class="row"><label class="navbtn" style="cursor:pointer">${FORM.isNew ? "Escolher o PDF limpo da prova…" : "Trocar o PDF…"}
      <input type="file" id="fPdf" accept="application/pdf,.pdf" class="hidden" ${FORM.released ? "disabled" : ""}></label>
      <span class="mini" id="fPdfName"></span></div>
    <div id="fBody" class="${FORM.isNew ? "hidden" : ""}">
      <h3>Páginas → questões</h3>
      <p class="sub">Uma página pode ser dividida entre questões só no barema; aqui cada página vai para <b>uma</b> questão
        (ex.: q1a / q1b para separar os itens em páginas). Vazio = <b>não corrigir</b> (folha de fórmulas).</p>
      <div class="thumbs" id="fThumbs"></div>
      <h3>Questões</h3><table class="t" id="fQs"></table>
      <h3>Identificação na capa</h3>
      <p class="sub">Retângulo <span style="color:#1a73e8">azul</span> = matrícula (com as 10 caixas), <span style="color:#188038">verde</span> = nome.
        Propostos pelos rótulos do PDF; para redesenhar, escolha qual e arraste sobre a página.</p>
      <div class="row"><button class="ghost" id="fRegM">Redesenhar matrícula</button><button class="ghost" id="fRegN">Redesenhar nome</button>
        <span class="mini" id="fBoxes"></span></div>
      <div class="regwrap" id="fRegWrap"><canvas id="fRegCanvas"></canvas></div>
      <h3>Opções</h3>
      <label style="display:flex;gap:8px;align-items:center;color:#202124"><input type="checkbox" id="fShadow" ${FORM.shadow ? "checked" : ""}>
        Modo sombra: <b>toda</b> identidade passa pela fila (uma tecla por caderno). Recomendado nas primeiras provas.</label>
      <p class="sub" style="margin-top:10px">Só estes alunos podem fazer a prova (opcional, uma matrícula por linha — ex.: exame especial).
        Um caderno atribuído a outro aluno vai para a fila.</p>
      <textarea id="fElig" rows="3" style="width:100%;font-family:ui-monospace,monospace;font-size:13px">${esc(FORM.eligible)}</textarea>
    </div>
    <div class="row" style="margin-top:14px"><button class="save" id="fSave" ${FORM.isNew ? "disabled" : ""}>Salvar</button>
      <button class="ghost" id="fCancel">Cancelar</button></div>
    <div id="fMsg" class="msg"></div>`;
  $("fCancel").onclick = () => { FORM = null; EX ? openExam(EX.layout.run_id) : loadList(); };
  $("fTitle").oninput = () => { if (FORM.isNew && !FORM.idTouched) $("fId").value = slug($("fTitle").value); };
  $("fId").oninput = () => { FORM.idTouched = true; };
  $("fPdf").onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    FORM.bytes = new Uint8Array(await f.arrayBuffer()); $("fPdfName").textContent = f.name;
    await loadFormDoc(true);
  };
  $("fShadow").onchange = (e) => { FORM.shadow = e.target.checked; };
  $("fRegM").onclick = () => { FORM.drawing = "matricula"; say("fMsg", "Arraste sobre a página para marcar a matrícula."); };
  $("fRegN").onclick = () => { FORM.drawing = "nome"; say("fMsg", "Arraste sobre a página para marcar o nome."); };
  $("fSave").onclick = saveForm;
  if (!FORM.isNew && existing.modelUrl) {
    say("fMsg", "Carregando o modelo…");
    try { FORM.bytes = new Uint8Array(await (await fetch(existing.modelUrl)).arrayBuffer()); await loadFormDoc(false); say("fMsg", ""); }
    catch (e) { say("fMsg", "Não foi possível abrir o modelo: " + e.message, "err"); }
  }
}

async function loadFormDoc(fresh) {
  const P = await pdfjs();
  FORM.doc = await P.getDocument({ data: FORM.bytes.slice(), isEvalSupported: false }).promise;
  const n = FORM.doc.numPages;
  if (fresh || FORM.map.length !== n) {
    const pr = await proposeMap(FORM.doc);
    FORM.map = pr.map; FORM.prompts = { ...pr.prompts, ...(fresh ? {} : FORM.prompts) };
  }
  if (fresh || !FORM.regions || !FORM.regions.matricula) FORM.regions = await E.proposeRegions(await FORM.doc.getPage(1));
  $("fBody").classList.remove("hidden"); $("fSave").disabled = false;
  // thumbnails + question inputs
  const th = $("fThumbs"); th.innerHTML = "";
  for (let i = 1; i <= n; i++) {
    const d = document.createElement("div"); d.className = "thumb";
    const cv = document.createElement("canvas"); const pg = await FORM.doc.getPage(i);
    const vp = pg.getViewport({ scale: 240 / pg.getViewport({ scale: 1 }).width });
    cv.width = vp.width; cv.height = vp.height;
    await pg.render({ canvasContext: cv.getContext("2d"), viewport: vp }).promise;
    d.append(cv, Object.assign(document.createElement("div"), { textContent: `p. ${i}` }));
    const inp = Object.assign(document.createElement("input"), { value: FORM.map[i - 1] || "", placeholder: "não corrigir" });
    inp.disabled = FORM.released;
    inp.oninput = () => { FORM.map[i - 1] = inp.value.trim() || null; renderFormQs(); };
    d.append(inp); th.append(d);
  }
  renderFormQs();
  await renderRegions();
  checkBoxes();
}
function renderFormQs() {
  const qs = [...new Set(FORM.map.filter(Boolean))];
  $("fQs").innerHTML = `<tr><th>Questão</th><th>Páginas</th><th>Título curto (aparece na correção)</th></tr>` + qs.map((q) =>
    `<tr><td><b>${C.esc(q)}</b></td><td class="num">${FORM.map.map((x, i) => x === q ? i + 1 : null).filter(Boolean).join(", ")}</td>
      <td><input data-q="${C.esc(q)}" value="${C.esc(FORM.prompts[q] || "")}" style="width:100%"></td></tr>`).join("");
  $("fQs").querySelectorAll("input[data-q]").forEach((i) => i.oninput = () => { FORM.prompts[i.dataset.q] = i.value; });
}
async function renderRegions() {
  const pg = await FORM.doc.getPage(1), cv = $("fRegCanvas");
  const vp = pg.getViewport({ scale: 900 / pg.getViewport({ scale: 1 }).width });
  cv.width = vp.width; cv.height = vp.height;
  await pg.render({ canvasContext: cv.getContext("2d"), viewport: vp }).promise;
  drawRegions();
  let start = null;
  const frac = (e) => { const r = cv.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height }; };
  cv.onmousedown = (e) => { if (FORM.drawing) start = frac(e); };
  cv.onmousemove = (e) => {
    if (!start) return; const p = frac(e);
    FORM.regions[FORM.drawing] = { x: Math.min(start.x, p.x), y: Math.min(start.y, p.y), w: Math.abs(p.x - start.x), h: Math.abs(p.y - start.y) };
    drawRegions();
  };
  cv.onmouseup = () => { if (start) { start = null; FORM.drawing = null; say("fMsg", ""); checkBoxes(); } };
}
function drawRegions() {
  const w = $("fRegWrap"); w.querySelectorAll(".reg").forEach((x) => x.remove());
  const add = (r, cls) => { if (!r) return; const d = document.createElement("div"); d.className = "reg " + cls;
    Object.assign(d.style, { left: r.x * 100 + "%", top: r.y * 100 + "%", width: r.w * 100 + "%", height: r.h * 100 + "%" }); w.append(d); };
  add(FORM.regions.matricula, "m"); add(FORM.regions.nome, "n");
  for (const b of FORM.boxes || []) add(b, "b");
}
// The worker finds the digit boxes inside the matrícula region of the model.
let boxTimer = null;
function checkBoxes() {
  clearTimeout(boxTimer);
  FORM.boxP = new Promise((done) => { boxTimer = setTimeout(async () => {
    try {
      if (!FORM || !FORM.doc || !FORM.regions.matricula) { $("fBoxes").textContent = "sem região de matrícula"; FORM && (FORM.boxes = []); return; }
      $("fBoxes").textContent = "procurando as caixas…";
      const pool = await ensurePool(null, FORM.doc, FORM.regions);
      FORM.boxes = (pool.boxes || []).map((b) => ({ x: b.x / pool.tw, y: b.y / pool.th, w: b.w / pool.tw, h: b.h / pool.th }));
      $("fBoxes").innerHTML = FORM.boxes.length >= 8
        ? `<span class="ok">✓ ${FORM.boxes.length} caixas de matrícula encontradas (leitura automática)</span>`
        : `<span class="warn">nenhuma fileira de caixas encontrada: toda identidade irá para a fila</span>`;
      drawRegions();
    } catch (e) { $("fBoxes").textContent = "erro: " + e.message; }
    finally { done(); }
  }, 400); });
}

async function saveForm() {
  const title = $("fTitle").value.trim(), runId = FORM.isNew ? $("fId").value.trim() : FORM.runId;
  if (!title) return say("fMsg", "Título obrigatório.", "err");
  if (!/^[a-z0-9-]{1,60}$/.test(runId)) return say("fMsg", "ID: letras minúsculas, números e hífens.", "err");
  if (!FORM.doc) return say("fMsg", "Escolha o PDF limpo da prova.", "err");
  if (!FORM.semester) return say("fMsg", "Escolha o semestre (no topo da página).", "err");
  const eligible = $("fElig").value.split(/\s+/).map((x) => x.replace(/\D/g, "")).filter((x) => x.length >= 6);
  $("fSave").disabled = true; say("fMsg", "Salvando…");
  if (FORM.boxP) await FORM.boxP;               // the box count comes from the detection in progress
  const r = await C.api({ action: "saveExam", runId, title, semester: FORM.semester, nPages: FORM.doc.numPages, pageMap: FORM.map,
    questions: Object.entries(FORM.prompts).map(([id, prompt]) => ({ id, prompt })), regions: FORM.regions,
    boxes: (FORM.boxes || []).length, eligible, shadow: FORM.shadow });
  if (!r.ok) { $("fSave").disabled = false; return say("fMsg", C.errOf(r), "err"); }
  if (FORM.bytes && (FORM.isNew || $("fPdfName").textContent)) {
    say("fMsg", "Enviando o PDF do modelo…");
    const u = await C.api({ action: "uploadFile", runId, kind: "model", dataBase64: toB64(FORM.bytes) });
    if (!u.ok) { $("fSave").disabled = false; return say("fMsg", "Prova salva, mas o PDF não foi enviado: " + C.errOf(u), "err"); }
  }
  MODEL.run = runId; MODEL.doc = FORM.doc; POOL_RUN = null;   // template must be reloaded with the saved regions
  FORM = null;
  await openExam(runId);
}

// ================================================================== worker pool
// The pool keeps the model loaded; a different run (or new regions) reloads it.
async function ensurePool(runId, doc, regions) {
  const sig = (runId || "form") + JSON.stringify(regions || {});
  if (POOL && POOL_RUN === sig) return POOL;
  if (!POOL) POOL = new E.Pool(new URL("./exam-worker.js", location.href).href);
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) pages.push(await E.renderPage(await doc.getPage(i)));
  const t = await POOL.setTemplate(pages, regions || null);
  POOL.boxes = t.boxes; POOL.tw = pages[0].w; POOL.th = pages[0].h; POOL.digits = t.digits;
  POOL_RUN = sig;
  return POOL;
}
async function modelDoc() {
  if (MODEL.run === EX.layout.run_id && MODEL.doc) return MODEL.doc;
  if (!EX.modelUrl) throw new Error("o PDF do modelo não foi enviado (abra “Modelo” e salve de novo)");
  const P = await pdfjs();
  const bytes = new Uint8Array(await (await fetch(EX.modelUrl)).arrayBuffer());
  MODEL = { run: EX.layout.run_id, doc: await P.getDocument({ data: bytes, isEvalSupported: false }).promise };
  return MODEL.doc;
}

// ================================================================== exam view
async function openExam(runId) {
  $("pvList").classList.add("hidden"); $("pvForm").classList.add("hidden"); $("pvExam").classList.remove("hidden");
  const r = await C.api({ action: "getExam", runId });
  if (!r.ok) { $("pvExam").innerHTML = `<div class="card err">${C.esc(C.errOf(r))}</div>`; return; }
  if (!EX || EX.layout.run_id !== runId) { QI = 0; SEL = null; OPEN_BK = null; }
  EX = r.data;
  index();
  renderExam();
}
let PG = {}, IDS = {}, ROS = {}, BK = [], N = 0;
function index() {
  PG = Object.fromEntries(EX.pages.map((p) => [p.key, p]));
  IDS = Object.fromEntries(EX.identities.map((x) => [x.booklet_id, x]));
  ROS = Object.fromEntries(EX.roster.map((x) => [x.matricula, x]));
  BK = EX.final.booklets; N = EX.layout.n_pages;
}
const needsPerson = (b) => { const id = IDS[b.id]; return !id || id.status === "pending" || !id.matricula; };
const nameOf = (m) => m ? (ROS[m]?.nome || m) : "";

function checklist() {
  const L = EX.layout, fin = EX.final, items = [];
  const pend = BK.filter(needsPerson).length;
  const mats = BK.map((b) => IDS[b.id]?.matricula).filter(Boolean);
  const dups = [...new Set(mats.filter((m, i) => mats.indexOf(m) !== i))];
  const qs = [...new Set(L.page_map.filter(Boolean))];
  const noRub = qs.filter((q) => !EX.rubricQuestions.includes(q));
  const extrasNoQ = BK.reduce((s, b) => s + b.extras.filter((e) => !e.question).length, 0);
  const incomplete = BK.filter((b) => b.missing.some((k) => L.page_map[k - 1])).length;
  const notUp = BK.flatMap((b) => [...Object.values(b.pages), ...b.extras.map((e) => e.key)]).filter((k) => !PG[k]?.image_path).length;
  items.push([EX.pages.length ? "y" : "n", `${C.pl(EX.pages.length, "página enviada", "páginas enviadas")}, ${C.pl(BK.length, "caderno", "cadernos")}`]);
  items.push([pend ? "n" : "y", pend ? `${C.pl(pend, "identidade a confirmar", "identidades a confirmar")}` : "todas as identidades resolvidas"]);
  if (dups.length) items.push(["n", `aluno em dois cadernos: ${dups.map(nameOf).join(", ")}`]);
  if (fin.loose.length) items.push(["n", `${C.pl(fin.loose.length, "folha solta", "folhas soltas")} sem caderno`]);
  if (extrasNoQ) items.push(["n", `${C.pl(extrasNoQ, "folha extra", "folhas extras")} sem questão (anexar ou descartar)`]);
  if (notUp) items.push(["n", `${C.pl(notUp, "página", "páginas")} ainda não enviada(s)`]);
  items.push([noRub.length ? "n" : "y", noRub.length ? `sem barema: ${noRub.join(", ")} (defina na página de correção)` : "barema definido em todas as questões"]);
  if (incomplete) items.push(["w", `${C.pl(incomplete, "caderno incompleto", "cadernos incompletos")} (as páginas faltantes ficam sem imagem)`]);
  if (fin.blank.length) items.push(["w", `${C.pl(fin.blank.length, "página em branco separada", "páginas em branco separadas")} (confira abaixo)`]);
  return { items, blocking: items.some((x) => x[0] === "n") };
}

function renderExam() {
  const L = EX.layout, esc = C.esc, ck = checklist();
  const queue = BK.filter(needsPerson);
  const ids = Object.values(IDS), conf = ids.filter((x) => x.status === "confirmed").length, auto = ids.filter((x) => x.status === "auto").length;
  const eligible = L.eligible ? new Set(L.eligible) : null;
  const taken = new Set(BK.map((b) => IDS[b.id]?.matricula).filter(Boolean));
  const absent = EX.roster.filter((r) => r.status === "ativo" && (!eligible || eligible.has(r.matricula)) && !taken.has(r.matricula));
  $("pvExam").innerHTML = `
  <div class="card">
    <div class="pager"><button class="ghost" id="xBack">← Provas</button>
      <h2 style="margin:0">${esc(EX.run?.title || L.run_id)}</h2>
      ${L.released_at ? `<span class="pill">disponível na correção</span>` : `<span class="pill off">oculta da correção</span>`}
      <span class="mini">${esc(L.run_id)} · ${esc(L.semester)} · ${L.n_pages} p./caderno · ${L.boxes ? L.boxes + " caixas" : "sem caixas"}${L.shadow ? " · modo sombra" : ""}</span>
      <span style="margin-left:auto"></span><button class="ghost" id="xModel">Modelo</button><button class="ghost" id="xReload">Atualizar</button></div>
    <ul class="chk" style="margin-top:12px">${ck.items.map(([k, t]) => `<li class="${k}">${esc(t)}</li>`).join("")}</ul>
    <div class="row"><button class="save" id="xRelease" ${ck.blocking ? "disabled" : ""}>${L.released_at ? "Disponibilizar de novo (atualiza os cadernos)" : "Disponibilizar na correção"}</button>
      <span class="mini">${ids.length ? `${conf} confirmadas · ${auto} automáticas · ${ids.length - conf - auto} pendentes` : ""}</span></div>
    <div id="xMsg" class="msg"></div>
  </div>
  <div class="card">
    <h2>Scans</h2>
    <p class="sub">Arraste todos os PDFs escaneados (pode ser em várias vezes). A ordem é a dos nomes (p1, p2, …, p10). Cada página é
      analisada neste navegador e enviada já tratada; páginas já enviadas são puladas, então dá para retomar.</p>
    <div class="drop" id="xDrop">Arraste os PDFs aqui ou <label style="color:#1a73e8;cursor:pointer;text-decoration:underline">escolha
      <input type="file" id="xPdf" accept="application/pdf,.pdf" multiple class="hidden"></label></div>
    <div id="xProg" class="hidden"><div class="bar"><div id="xBar"></div></div>
      <div class="row"><span id="xProgTxt" class="mini"></span><button class="ghost" id="xStop" style="padding:3px 10px">Parar</button></div></div>
    <div id="xScanMsg" class="msg"></div>
  </div>
  <div class="card" id="xQueueCard">
    <h2>Identidades a confirmar <span class="mini">(${queue.length})</span></h2>
    <div id="xQueue"></div>
  </div>
  <div class="card" id="xPagesCard"></div>
  <div class="card">
    <h2>Cadernos <span class="mini">(${BK.length})</span></h2>
    <div class="legend"><span style="--c:#ceead6">página</span><span style="--c:#fde293">posição deduzida (conferir)</span>
      <span style="--c:#f6aea9">faltando</span><span style="--c:#d2e3fc">folha extra</span></div>
    <div class="scroll" style="margin-top:8px"><table class="t" id="xBk"></table></div>
  </div>
  <div class="card"><h2>Sem caderno <span class="mini">(${absent.length})</span></h2>
    <p class="sub">Alunos ativos${eligible ? " da lista de quem pode fazer esta prova" : ""} sem caderno identificado.</p>
    <div class="mini">${absent.map((r) => `${esc(r.nome)} <span class="num">(${esc(r.matricula)}, ${esc(r.turma)})</span>`).join(" · ") || "—"}</div></div>`;
  $("xBack").onclick = () => { if (RUNNING) return; EX = null; loadList(); };
  $("xReload").onclick = () => openExam(L.run_id);
  $("xModel").onclick = () => openForm(EX);
  $("xRelease").onclick = release;
  $("xPdf").onchange = (e) => { const f = [...e.target.files]; e.target.value = ""; processScans(f); };
  const drop = $("xDrop");
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add("over"); };
  drop.ondragleave = () => drop.classList.remove("over");
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove("over"); processScans([...e.dataTransfer.files]); };
  $("xStop").onclick = () => { STOP = true; $("xProgTxt").textContent += " — parando após as páginas em andamento…"; };
  renderQueue(); renderLoose(); renderBooklets();
}

// ------------------------------------------------------------------ identity queue
function renderQueue() {
  const queue = BK.filter(needsPerson), box = $("xQueue"), esc = C.esc;
  if (!queue.length) { box.innerHTML = `<p class="mini">${BK.length ? "Nenhuma pendente." : "Nenhum caderno ainda."}</p>`; return; }
  if (QI >= queue.length) QI = 0;
  const b = queue[QI], id = IDS[b.id] || {}, pr = id.proposal || {};
  const cover = b.pages["1"] || Object.values(b.pages)[0] || b.extras[0]?.key;
  const pg = PG[cover] || {};
  const reading = pr.reading || "";
  const cands = [];
  for (const t of pr.top || []) if (ROS[t.matricula]) cands.push(t.matricula);
  if (pr.matricula && !cands.includes(pr.matricula)) cands.unshift(pr.matricula);
  if (SEL === null) SEL = pr.matricula || cands[0] || null;
  const digits = (m) => reading ? [...m].map((c, i) => reading[i] === c ? c : `<span class="x">${c}</span>`).join("") : m;
  const candBtn = (m, k) => `<button class="cand ${SEL === m ? "sel" : ""}" data-m="${esc(m)}"><span class="k">${k ?? ""}</span>
     <b>${esc(nameOf(m))}</b> <span class="dig">${digits(m)}</span> <span class="mini">${esc(ROS[m]?.turma || "")}${ROS[m] && ROS[m].status !== "ativo" ? " · " + esc(ROS[m].status) : ""}</span></button>`;
  box.innerHTML = `<div class="pager"><button class="ghost" id="qPrev">←</button>
      <span class="mini">${QI + 1} de ${queue.length} · caderno #${BK.indexOf(b) + 1}</span><button class="ghost" id="qNext">→</button></div>
    <div class="idcard">
      <div><img class="head" id="qHead" alt="cabeçalho do caderno">
        ${reading ? `<div class="mini" style="margin-top:6px">Leitura das caixas: <span class="dig">${esc(reading)}</span></div>` : ""}
        ${(pr.reasons || []).length ? `<div class="warn mini">${esc(pr.reasons.join(" · "))}</div>` : ""}</div>
      <div>${cands.slice(0, 3).map((m, i) => candBtn(m, i + 1)).join("")}
        <input id="qSearch" placeholder="Buscar na turma (nome ou matrícula)" style="width:100%;margin-top:6px">
        <div id="qRes"></div>
        <div class="row"><button class="save" id="qOk">Confirmar (Enter)</button></div>
        <p class="mini">Teclas: 1/2/3 escolhe · Enter confirma · ←/→ navega</p></div>
    </div><div id="qMsg" class="msg"></div>`;
  const path = pg.head_path || pg.image_path;
  urlsFor([path]).then((u) => { const im = $("qHead"); if (im && u[path]) { im.src = u[path]; if (!pg.head_path) { im.style.objectFit = "cover"; im.style.objectPosition = "top"; im.style.aspectRatio = "3 / 1"; } } });
  box.querySelectorAll(".cand[data-m]").forEach((x) => x.onclick = () => { SEL = x.dataset.m; renderQueue(); });
  $("qPrev").onclick = () => { QI = (QI - 1 + queue.length) % queue.length; SEL = null; renderQueue(); };
  $("qNext").onclick = () => { QI = (QI + 1) % queue.length; SEL = null; renderQueue(); };
  $("qOk").onclick = confirmIdentity;
  $("qSearch").oninput = () => {
    const q = norm($("qSearch").value.trim());
    if (q.length < 2) { $("qRes").innerHTML = ""; return; }
    const hits = EX.roster.filter((r) => norm(r.nome).includes(q) || r.matricula.includes(q))
      .sort((a, b) => (a.status === "ativo" ? 0 : 1) - (b.status === "ativo" ? 0 : 1)).slice(0, 8);
    $("qRes").innerHTML = hits.map((r) => candBtn(r.matricula)).join("") || `<p class="mini">Ninguém com esse nome na turma.</p>`;
    $("qRes").querySelectorAll(".cand[data-m]").forEach((x) => x.onclick = () => { SEL = x.dataset.m; confirmIdentity(); });
  };
  $("qSearch").onkeydown = (e) => {
    if (e.key === "Enter") { const first = $("qRes").querySelector(".cand[data-m]"); if (first) { SEL = first.dataset.m; confirmIdentity(); } e.preventDefault(); }
  };
}
async function confirmIdentity() {
  const queue = BK.filter(needsPerson), b = queue[QI];
  if (!b || !SEL) return say("qMsg", "Escolha um aluno.", "err");
  $("qOk").disabled = true;
  const r = await C.api({ action: "setIdentity", runId: EX.layout.run_id, bookletId: b.id, matricula: SEL });
  if (!r.ok) { $("qOk").disabled = false; return say("qMsg", C.errOf(r), "err"); }
  IDS[b.id] = { ...(IDS[b.id] || {}), booklet_id: b.id, matricula: SEL, status: "confirmed" };
  EX.identities = Object.values(IDS);
  SEL = null;
  renderExam();
}
function onKey(e) {
  if (!EX || $("pvExam").classList.contains("hidden") || !$("xQueue") || C.root.classList.contains("hidden")) return;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
  const cands = [...$("xQueue").querySelectorAll(".idcard > div:last-child > .cand[data-m]")];
  if (/^[1-3]$/.test(e.key) && cands[+e.key - 1]) { SEL = cands[+e.key - 1].dataset.m; renderQueue(); e.preventDefault(); }
  else if (e.key === "Enter" && $("qOk")) { confirmIdentity(); e.preventDefault(); }
  else if (e.key === "ArrowRight" && $("qNext")) { $("qNext").click(); e.preventDefault(); }
  else if (e.key === "ArrowLeft" && $("qPrev")) { $("qPrev").click(); e.preventDefault(); }
}

// ------------------------------------------------------------------ pages to decide
function pageCard(key, ctx) {
  const esc = C.esc, ov = (EX.layout.overrides || {})[key];
  const qs = [...new Set(EX.layout.page_map.filter(Boolean))];
  const bkOpts = BK.map((b, i) => `<option value="${esc(b.id)}">#${i + 1} ${esc(nameOf(IDS[b.id]?.matricula) || "?")}</option>`).join("");
  return `<div class="pgcard" data-key="${esc(key)}"><img data-path="${esc(PG[key]?.image_path || "")}" alt="">
    <div class="mini">${esc(PG[key]?.file_name || "")} p.${PG[key]?.page_no ?? "?"}${ctx ? " · " + esc(ctx) : ""}</div>
    <select data-act><option value="">— ação —</option><option value="rot">girar 180°</option>
      <option value="move">pôr num caderno…</option><option value="discard">descartar</option>
      ${ov ? `<option value="undo">desfazer (automático)</option>` : ""}</select>
    <div class="hidden" data-move><select data-bk>${bkOpts}<option value="new">novo caderno</option></select>
      <select data-pos>${Array.from({ length: N }, (_, i) => `<option value="p${i + 1}">página ${i + 1}</option>`).join("")}
        ${qs.map((q) => `<option value="x${esc(q)}">extra → ${esc(q)}</option>`).join("")}</select>
      <button style="padding:3px 10px;margin-top:3px" data-apply>Aplicar</button></div></div>`;
}
function wirePageCards(root) {
  const imgs = [...root.querySelectorAll(".pgcard img[data-path]")];
  urlsFor(imgs.map((i) => i.dataset.path).filter(Boolean)).then((u) => imgs.forEach((i) => { if (u[i.dataset.path]) i.src = u[i.dataset.path]; }));
  imgs.forEach((i) => i.onclick = () => { if (!i.src) return; const z = document.createElement("div"); z.className = "zoom";
    z.innerHTML = `<img src="${i.src}">`; z.onclick = () => z.remove(); document.body.append(z); });
  root.querySelectorAll(".pgcard").forEach((card) => {
    const key = card.dataset.key, act = card.querySelector("[data-act]");
    act.onchange = async () => {
      const v = act.value; act.value = "";
      if (v === "move") return card.querySelector("[data-move]").classList.remove("hidden");
      if (v === "rot") return rotatePage(key);
      if (v === "discard") return override(key, { as: "discard" });
      if (v === "undo") return override(key, null);
    };
    card.querySelector("[data-apply]").onclick = () => {
      let bk = card.querySelector("[data-bk]").value; const pos = card.querySelector("[data-pos]").value;
      if (bk === "new") bk = "m-" + key;
      override(key, pos[0] === "p" ? { as: "page", booklet: bk, pos: +pos.slice(1) } : { as: "extra", booklet: bk, question: pos.slice(1) });
    };
  });
}
async function override(key, o) {
  const r = await C.api({ action: "setOverride", runId: EX.layout.run_id, key, override: o });
  if (!r.ok) return say("xMsg", C.errOf(r), "err");
  await openExam(EX.layout.run_id);
}
async function rotatePage(key) {
  const p = PG[key]; if (!p?.image_path) return;
  try {
    say("xMsg", "Girando a página…");
    const u = (await urlsFor([p.image_path]))[p.image_path];
    const img = new Image(); img.crossOrigin = "anonymous";
    await new Promise((ok, ko) => { img.onload = ok; img.onerror = () => ko(new Error("imagem")); img.src = u; });
    const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight;
    const ctx = c.getContext("2d"); ctx.translate(c.width, c.height); ctx.rotate(Math.PI); ctx.drawImage(img, 0, 0);
    const blob = await new Promise((ok) => c.toBlob(ok, "image/webp", 0.6));
    const up = await C.api({ action: "uploadFile", runId: EX.layout.run_id, kind: "page", key, dataBase64: await blobB64(blob) });
    if (!up.ok) throw new Error(C.errOf(up));
    await C.api({ action: "setRotated", runId: EX.layout.run_id, key, rotated: !p.rotated });
    p.rotated = !p.rotated; delete URLS[p.image_path];
    say("xMsg", "✓ Página girada.", "ok");
    renderLoose(); renderBooklets();
  } catch (e) { say("xMsg", "Não foi possível girar: " + e.message, "err"); }
}
function renderLoose() {
  const fin = EX.final, esc = C.esc;
  const extrasNoQ = BK.flatMap((b, i) => b.extras.filter((e) => !e.question).map((e) => ({ key: e.key, ctx: `extra do #${i + 1}` })));
  const inferred = BK.flatMap((b, i) => (b.inferred || []).filter((t) => b.pages[String(t)]).map((t) => ({ key: b.pages[String(t)], ctx: `#${i + 1} p.${t} deduzida` })));
  const parts = [];
  if (fin.loose.length) parts.push(`<h3>Folhas soltas (${fin.loose.length})</h3><p class="sub">Não se encaixam em nenhum caderno: ponha num caderno ou descarte.</p>
    <div class="thumbs">${fin.loose.map((k) => pageCard(k)).join("")}</div>`);
  if (extrasNoQ.length) parts.push(`<h3>Folhas extras (${extrasNoQ.length})</h3><p class="sub">Folhas que não são páginas do modelo
    (rascunho, folha a mais). Anexe a uma questão (“pôr num caderno… → extra”) ou descarte.</p>
    <div class="thumbs">${extrasNoQ.map((x) => pageCard(x.key, x.ctx)).join("")}</div>`);
  if (inferred.length) parts.push(`<details><summary><b>Posições deduzidas (${inferred.length})</b> — páginas quase sem texto impresso
    reconhecível, colocadas pela ordem do caderno; confira se quiser.</summary><div class="thumbs">${inferred.map((x) => pageCard(x.key, x.ctx)).join("")}</div></details>`);
  if (fin.blank.length) parts.push(`<details><summary><b>Páginas em branco (${fin.blank.length})</b> — separadas automaticamente
    (versos, folhas vazias). Só mexa se alguma tiver resposta.</summary><div class="thumbs">${fin.blank.map((k) => pageCard(k)).join("")}</div></details>`);
  if (fin.discarded.length) parts.push(`<details><summary>Descartadas (${fin.discarded.length})</summary><div class="thumbs">${fin.discarded.map((k) => pageCard(k)).join("")}</div></details>`);
  const card = $("xPagesCard");
  card.innerHTML = `<h2>Páginas a decidir</h2>${parts.join("") || `<p class="mini">Nada a decidir.</p>`}`;
  // details: load images only when opened
  card.querySelectorAll("details").forEach((d) => d.addEventListener("toggle", () => { if (d.open) wirePageCards(d); }, { once: true }));
  const open = document.createElement("div"); [...card.children].forEach((ch) => { if (ch.classList?.contains("thumbs")) wirePageCards(ch); });
}

// ------------------------------------------------------------------ booklets
function renderBooklets() {
  const esc = C.esc, pm = EX.layout.page_map;
  $("xBk").innerHTML = BK.length ? `<tr><th>#</th><th>Aluno</th><th>Identidade</th><th>Páginas</th></tr>` + BK.map((b, i) => {
    const id = IDS[b.id] || {};
    const st = id.status === "confirmed" ? `<span class="pill">confirmada</span>` : id.status === "auto" ? `<span class="pill tr">automática</span>` : `<span class="pill off">a confirmar</span>`;
    const sq = Array.from({ length: N }, (_, k) => {
      const t = k + 1, has = b.pages[String(t)];
      return `<span class="sq ${!has ? "miss" : (b.inferred || []).includes(t) ? "inf" : ""}" title="p. ${t}${pm[k] ? " (" + pm[k] + ")" : " (não corrigir)"}"></span>`;
    }).join("") + b.extras.map(() => `<span class="sq ext" title="folha extra"></span>`).join("");
    const row = `<tr class="bkrow" data-i="${i}"><td class="num">${i + 1}</td><td>${esc(nameOf(id.matricula)) || "<span class='mini'>?</span>"}
      ${id.matricula ? `<span class="mini num">${esc(id.matricula)}</span>` : ""}</td><td>${st}</td><td>${sq}</td></tr>`;
    if (OPEN_BK !== b.id) return row;
    const cards = Array.from({ length: N }, (_, k) => b.pages[String(k + 1)] ? pageCard(b.pages[String(k + 1)], `p.${k + 1}`) : "").join("") +
      b.extras.map((e) => pageCard(e.key, `extra${e.question ? " → " + e.question : ""}`)).join("");
    return row + `<tr><td colspan="4"><div class="thumbs" data-open>${cards}</div>
      <div class="row"><button class="ghost" data-reid="${esc(b.id)}" style="padding:3px 10px">Mudar a identidade…</button></div></td></tr>`;
  }).join("") : `<tr><td class="mini">Nenhum caderno ainda: envie os scans.</td></tr>`;
  $("xBk").querySelectorAll("tr.bkrow").forEach((tr) => tr.onclick = () => {
    const b = BK[+tr.dataset.i]; OPEN_BK = OPEN_BK === b.id ? null : b.id; renderBooklets();
  });
  const open = $("xBk").querySelector("[data-open]"); if (open) wirePageCards(open);
  const re = $("xBk").querySelector("[data-reid]");
  if (re) re.onclick = async () => {
    const m = (prompt("Matrícula do aluno deste caderno (10 dígitos):", IDS[re.dataset.reid]?.matricula || "") || "").replace(/\D/g, "");
    if (!m) return;
    if (!ROS[m]) return say("xMsg", "Matrícula fora da turma do semestre.", "err");
    const r = await C.api({ action: "setIdentity", runId: EX.layout.run_id, bookletId: re.dataset.reid, matricula: m });
    if (!r.ok) return say("xMsg", C.errOf(r), "err");
    await openExam(EX.layout.run_id);
  };
}

// ------------------------------------------------------------------ scans
async function sha16(bytes) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...h.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function processScans(files) {
  files = files.filter((f) => /\.pdf$/i.test(f.name) || f.type === "application/pdf")
               .sort((a, b) => a.name.localeCompare(b.name, "pt-BR", { numeric: true }));
  if (!files.length || RUNNING) return;
  if (EX.layout.released_at && !confirm("Esta prova já foi disponibilizada. Enviar mais scans mesmo assim? (Depois, “Disponibilizar de novo”.)")) return;
  RUNNING = true; STOP = false;
  const run = EX.layout.run_id;
  $("xProg").classList.remove("hidden"); say("xScanMsg", "Preparando o modelo…");
  let pool;
  try { pool = await ensurePool(run, await modelDoc(), EX.layout.regions); }
  catch (e) { RUNNING = false; return say("xScanMsg", "Não foi possível carregar o modelo: " + e.message, "err"); }
  const P = await pdfjs();
  const done = new Set(EX.pages.filter((p) => p.image_path).map((p) => p.key));
  let seq = EX.pages.reduce((m, p) => Math.max(m, p.seq), 0) + 1;
  const jobs = [];
  for (const f of files) {
    const bytes = new Uint8Array(await f.arrayBuffer()), h = await sha16(bytes);
    const doc = await P.getDocument({ data: bytes, isEvalSupported: false }).promise;
    for (let i = 1; i <= doc.numPages; i++) {
      const key = `${h}-${i}`, s = seq++;
      if (done.has(key)) continue;
      jobs.push({ key, file: h, name: f.name, page: i, seq: s, render: async () => E.renderPage(await doc.getPage(i)) });
    }
  }
  if (!jobs.length) { RUNNING = false; say("xScanMsg", "Todas essas páginas já tinham sido enviadas.", "ok"); return regroup(); }
  const byKey = Object.fromEntries(jobs.map((j) => [j.key, j]));
  let n = 0, errors = 0, batch = []; const t0 = Date.now();
  const flush = async () => {
    if (!batch.length) return;
    const b = batch; batch = [];
    const r = await C.api({ action: "saveScanPages", runId: run, pages: b });
    if (!r.ok) { errors += b.length; say("xScanMsg", "Falha ao registrar páginas: " + C.errOf(r), "err"); }
  };
  await E.analyse(pool, jobs, async (key, r) => {
    const j = byKey[key];
    try {
      if (!r.ok) throw new Error(r.error);
      const up = await C.api({ action: "uploadFile", runId: run, kind: "page", key, dataBase64: await blobB64(r.image) });
      if (!up.ok) throw new Error(C.errOf(up));
      if (r.head) await C.api({ action: "uploadFile", runId: run, kind: "head", key, dataBase64: await blobB64(r.head) });
      batch.push({ key, file_name: j.name, page_no: j.page, seq: j.seq, scores: r.scores, ink: r.ink, rotated: !!r.rotated,
                   image: true, head: !!r.head, digits: r.digits || null });
      if (batch.length >= 10) await flush();
    } catch (e) { errors++; console.warn(key, e); }
    n++;
    const el = (Date.now() - t0) / 1000, eta = Math.round(el / n * (jobs.length - n));
    $("xBar").style.width = (100 * n / jobs.length) + "%";
    $("xProgTxt").textContent = `${n} de ${jobs.length} páginas · ${Math.floor(eta / 60)} min ${eta % 60} s restantes` + (errors ? ` · ${errors} com erro` : "");
  }, () => STOP);
  await flush();
  RUNNING = false;
  say("xScanMsg", STOP ? `Parado: ${n} de ${jobs.length} páginas enviadas. Arraste os mesmos PDFs para continuar.`
    : `✓ ${n} páginas enviadas${errors ? `, ${errors} com erro (arraste os PDFs de novo para reenviar)` : ""}. Montando os cadernos…`, errors ? "warn" : "ok");
  await openExam(run);
  await regroup();
}

// Grouping + identities over ALL pages of the run (also after a partial upload).
async function regroup() {
  const run = EX.layout.run_id;
  const pages = EX.pages.filter((p) => Array.isArray(p.scores)).sort((a, b) => a.seq - b.seq)
    .map((p) => ({ key: p.key, file: p.key.split("-")[0], scores: p.scores, ink: p.ink }));
  if (!pages.length) return;
  const g = E.groupBooklets(pages, EX.layout.n_pages);
  // a page placed by position may need turning to match its booklet
  let turned = 0;
  for (const b of g.booklets) for (const [pos, key] of Object.entries(b.pages)) {
    const want = b.flips[pos];
    if (want !== null && want !== undefined && PG[key] && !!PG[key].rotated !== !!want && (b.inferred || []).includes(+pos)) {
      await rotatePage(key); turned++;
    }
  }
  const cand = EX.roster.filter((r) => r.status === "ativo");
  const eligible = EX.layout.eligible ? new Set(EX.layout.eligible) : null;
  const bk = g.booklets.map((b) => {
    const poss = Object.keys(b.pages).map(Number).sort((x, y) => x - y);
    const id = b.pages[poss[0]], cover = b.pages[1] ? PG[b.pages[1]] : null;
    return { id, digits: cover?.digits || null };
  });
  const prop = E.assign(bk, cand, eligible);
  const r = await C.api({ action: "saveGrouping", runId: run, grouping: { booklets: g.booklets, loose: g.loose, blank: g.blank }, proposals: prop });
  if (!r.ok) return say("xScanMsg", "Falha ao salvar os cadernos: " + C.errOf(r), "err");
  await openExam(run);
  say("xScanMsg", `✓ ${C.pl(g.booklets.length, "caderno montado", "cadernos montados")}` + (turned ? ` · ${turned} página(s) girada(s)` : ""), "ok");
}

async function release() {
  if (!confirm("Disponibilizar esta prova na página de correção (monitores passam a vê-la)?")) return;
  $("xRelease").disabled = true; say("xMsg", "Criando os itens de correção…");
  const r = await C.api({ action: "release", runId: EX.layout.run_id });
  if (!r.ok) { $("xRelease").disabled = false; return say("xMsg", (C.errOf(r)) + (r.data.problems ? ":\n• " + r.data.problems.join("\n• ") : ""), "err"); }
  await openExam(EX.layout.run_id);
  say("xMsg", `✓ Disponível na correção: ${r.data.booklets} cadernos, ${r.data.items} itens.`, "ok");
}
