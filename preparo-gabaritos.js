// ============================================================
//  preparo.html — aba "Gabaritos e relatórios" (ES module, loaded on first use).
//  Per correction (exam or activity), per question:
//    - número + título as the report shows them ("[4(c)] Desafio" -> "Questão 4(c) · Desafio");
//    - enunciado (exams; an activity's statement belongs to the quiz) — Markdown + LaTeX;
//    - gabarito — Markdown + LaTeX (older exam gabaritos are HTML and stay HTML), images
//      uploaded as {{asset:relatorios/<run>/<name>}}; live preview in the report's layout,
//      the "Atenção:" paragraph in its own yellow block, as the student sees it;
//    - the barème (THE editor: correcao.html links here), each criterion with its
//      competência (a skill of the semester's catalog, or "Redação / justificativa");
//    - bonus question, "para ir além" exercises.
//  The semester's skills catalog (competência -> one exercise list) is edited below the
//  editor. "Baixar gabarito": print layout (heading, statement with points, gabarito).
//  Saving: barème -> correction function (saveRubric); the rest -> preparo (gabSave),
//  which copies the skills it uses into report_questions.feedback.
// ============================================================

let C = null;                    // context from preparo.html
let RUNS = [], RUN = null, QI = 0, SKILLS = [], LIB = null, STATS = {}, GEN = 0;
let DIRTY = false, RUB_MODE = "table";
const SIGNED = {};               // asset path -> signed url

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (x) => String(Math.round((Number(x) || 0) * 100) / 100).replace(".", ",");
const norm = (t) => String(t || "").trim().toLowerCase().replace(/\s+/g, " ");
const say = (id, t, cls) => { const e = $(id); if (e) { e.className = "msg " + (cls || ""); e.innerHTML = t || ""; } };
// presentation criteria (same list as relatorios): preselected as "Redação / justificativa"
// when an older report has no explicit choice
const CLARITY = new Set(["Justificativa clara", "Redação clara", "Notação correta", "Apresentação clara",
  "Um passo por vez", "Lei em cada passo", "Definições claras", "Definições precisas", "Explicação clara",
  "Argumentação clara"]);

// ---------- libraries (KaTeX, marked, DOMPurify — the same files as the student page) ----------
let LIBS = null;
function loadLibs() {
  if (LIBS) return LIBS;
  const css = document.createElement("link"); css.rel = "stylesheet"; css.href = "lib/katex/katex.min.css"; document.head.appendChild(css);
  const one = (src) => new Promise((ok, ko) => { const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = () => ko(new Error(src)); document.head.appendChild(s); });
  LIBS = Promise.all([one("lib/katex/katex.min.js"), one("lib/marked.min.js"), one("lib/purify.min.js")]);
  return LIBS;
}
// identical to index.html's rich(): math first, then Markdown, then sanitize
function rich(md) {
  const math = [];
  const pt = String(md || "").replace(/\$\$([\s\S]+?)\$\$|\$([^$]+)\$/g, (m, d, i) => {
    let h; try { h = katex.renderToString(d || i, { throwOnError: false, displayMode: !!d }); } catch { h = m; }
    return "@@M" + (math.push(h) - 1) + "@@";
  });
  let html; try { html = marked.parse(pt, { breaks: true }); } catch { html = pt.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c])); }
  html = html.replace(/@@M(\d+)@@/g, (_, k) => math[+k]);
  return window.DOMPurify ? DOMPurify.sanitize(html, { ADD_TAGS: ["semantics", "annotation"], ADD_ATTR: ["encoding"] }) : "";
}
const isHtml = (g) => /^\s*</.test(String(g || ""));
// a gabarito as the student page renders it: activities Markdown; exams HTML (older) or Markdown
function gabHtml(g, kind) {
  const withUrls = String(g || "").replace(/\{\{asset:([A-Za-z0-9_\-./]+)\}\}/g, (_m, p) => SIGNED[p] || "");
  return kind === "prova" && isHtml(withUrls) ? (window.DOMPurify ? DOMPurify.sanitize(withUrls) : "") : rich(withUrls);
}
async function signAssets(texts) {
  const need = new Set();
  for (const t of texts) for (const m of String(t || "").matchAll(/\{\{asset:([A-Za-z0-9_\-./]+)\}\}/g)) if (!SIGNED[m[1]]) need.add(m[1]);
  if (!need.size) return;
  const r = await C.api({ action: "gabSign", paths: [...need] });
  if (r.ok) Object.assign(SIGNED, r.data.urls);
}
// "Atenção:" paragraph -> its own yellow block (same rule as index.html)
function splitAtencao(body, card) {
  for (const par of [...body.querySelectorAll("p")]) {
    const first = par.firstElementChild;
    if (!first || !["EM", "B", "STRONG"].includes(first.tagName) || first.textContent.trim() !== "Atenção:" || par.firstChild !== first) continue;
    const a = document.createElement("div"); a.className = "rp-aten";
    const lab = document.createElement("b"); lab.textContent = "Atenção:";
    first.remove(); a.appendChild(lab);
    if (par.firstChild && par.firstChild.nodeType === 3) par.firstChild.textContent = par.firstChild.textContent.replace(/^\s+/, "");
    while (par.firstChild) a.appendChild(par.firstChild);
    par.remove(); card.appendChild(a);
  }
}
function qLabel(numero, titulo) {
  const m = String(titulo || "").match(/^\[([^\]]+)\]\s*(.*)$/);
  return m ? { num: "Questão " + m[1], short: m[1], tit: m[2] } : { num: "Questão " + numero, short: String(numero), tit: titulo };
}

// ---------- exercises: [["02",[1,2]],["@ilc-atividade14",[3]]] <-> "02: 1, 2; @ilc-atividade14: 3" ----------
const exToText = (ex) => (ex || []).map(([l, ns]) => `${l}: ${ns.join(", ")}`).join("; ");
function textToEx(t) {
  const out = [], errors = [];
  for (const part of String(t || "").split(";").map((x) => x.trim()).filter(Boolean)) {
    const m = part.match(/^(@[a-z0-9-]+|[A-Za-z0-9]{1,8})\s*:\s*([\d\s,]+)$/);
    if (!m) { errors.push(part); continue; }
    const ns = m[2].split(",").map((x) => parseInt(x, 10)).filter((n) => n > 0);
    if (ns.length) out.push([m[1], ns]);
  }
  return { ex: out, errors };
}

// =====================================================================
export function init(ctx) {
  C = ctx;
  C.root.innerHTML = `
  <div class="card">
    <h2>Gabaritos e relatórios</h2>
    <p class="sub">Para cada correção: gabarito, barema e competências de cada questão — o que o aluno vê no relatório.
      O barema é editado aqui (a página de correção tem um link para cá). Mudar os pontos re-precifica as respostas
      pendentes; as notas já dadas por uma pessoa não mudam.</p>
    <div class="row"><label><input type="checkbox" id="gArch"> mostrar arquivadas</label></div>
    <div class="scroll" style="margin-top:8px;max-height:300px"><table class="t" id="gRuns"></table></div>
    <div id="gMsg" class="msg"></div>
  </div>
  <div class="card hidden" id="gEd"></div>
  <div class="card">
    <details id="gSkBox"><summary style="cursor:pointer"><b>Competências do semestre</b> <span class="mini" id="gSkCount"></span></summary>
      <p class="sub" style="margin-top:8px">Cada competência com <b>uma</b> lista de exercícios, do mais simples ao mais difícil:
        <code>02: 1, 2, 4; DN: 2; @ilc-atividade14: 3</code> (lista 02, lista de dedução natural, questão 3 da atividade 14).
        No barema, cada critério recebe uma competência. Um relatório guarda uma cópia das competências que usa:
        mudar o catálogo só altera um relatório quando a questão é salva de novo.</p>
      <div id="gSk"></div>
      <div id="gSkMsg" class="msg"></div>
    </details>
  </div>
  <style>
    .gq { display:flex; gap:6px; flex-wrap:wrap; margin:10px 0 4px; }
    .gq button { background:#fff; color:#202124; border:1px solid #dadce0; padding:5px 10px; font-size:13px; }
    .gq button.on { border-color:#1a73e8; background:#e8f0fe; color:#1a73e8; font-weight:600; }
    .gq .st { font-size:11px; color:#5f6368; margin-left:4px; letter-spacing:1px; }
    .ged { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:16px; margin-top:8px; }
    @media (max-width: 900px) { .ged { grid-template-columns:1fr; } }
    .ged label.f { display:block; margin:10px 0 3px; font-weight:600; color:#3c4043; }
    .ged textarea { width:100%; font:13px/1.45 ui-monospace, Menlo, Consolas, monospace; padding:7px 8px; border:1px solid #dadce0; border-radius:6px; }
    .ged input.w { width:100%; }
    .prev { position:sticky; top:8px; background:#fff; border:1px solid #dadce0; border-radius:8px; padding:14px 16px; font-size:15px; }
    .prev .rp-qtitle { font-size:17px; font-weight:600; }
    .rp-enun { background:#f5f4f1; border-left:4px solid #b9b4a7; padding:8px 12px; margin-top:10px; font-size:14px; line-height:1.5; overflow-x:auto; }
    .rp-enun h1, .rp-enun h2, .rp-enun h3 { font-size:14.5px; margin:2px 0 6px; } .rp-enun p { margin:4px 0; }
    table.rp-crit { width:100%; border-collapse:collapse; margin-top:10px; font-size:14px; }
    table.rp-crit td { padding:7px 4px; border-bottom:1px solid #eee; vertical-align:top; }
    table.rp-crit td.rp-mark { width:22px; font-weight:700; font-size:16px; color:#aaa; }
    table.rp-crit td.rp-pts { text-align:right; white-space:nowrap; width:72px; color:#888; }
    .rp-lab { font-weight:600; } .rp-det { color:#666; font-size:12.5px; }
    .rp-gab { background:#eef3f7; border-left:4px solid #3b6ea5; padding:10px 14px; margin-top:12px; font-size:14px; line-height:1.5; overflow-x:auto; }
    .rp-gab h3 { margin:0 0 4px; font-size:14.5px; color:#2c5580; } .rp-gab p { margin:4px 0; }
    .rp-aten { background:#fff6cc; border-left:4px solid #e0b000; padding:9px 14px; margin-top:8px; font-size:14px; line-height:1.5; }
    .rp-aten > b { color:#7a5c00; margin-right:4px; }
    .rp-gab .lei { color:#6b6b6b; font-size:12.5px; } .rp-gab img { max-width:100%; }
    .rp-gab .tree { text-align:center; } .rp-gab .tree img { width:100%; max-width:680px; }
    table.rub { width:100%; border-collapse:collapse; margin-top:6px; font-size:13px; }
    table.rub th { text-align:left; font-size:11.5px; color:#5f6368; font-weight:600; padding:4px; }
    table.rub td { padding:3px 4px; vertical-align:top; }
    table.rub input, table.rub select { width:100%; padding:5px 6px; font-size:13px; }
    table.rub input.pts { text-align:right; }
    table.rub td.tools { white-space:nowrap; } table.rub td.tools button { padding:3px 7px; font-size:12px; }
    .eff table { border-collapse:collapse; margin-top:6px; } .eff td, .eff th { padding:2px 8px; font-size:12.5px; text-align:left; }
    .help { background:#f8f9fa; border:1px solid #e0e0e0; border-radius:6px; padding:8px 10px; font-size:13px; margin-top:6px; }
    .help ul { margin:4px 0 0; padding-left:18px; } .help li { margin:3px 0; }
    table.sk input { width:100%; padding:4px 6px; font-size:13px; } table.sk td { padding:3px 4px; }
    table.sk tr.arch td { opacity:.5; }
    .lib { max-height:260px; overflow:auto; border:1px solid #e0e0e0; border-radius:6px; margin-top:6px; }
    .lib div { padding:5px 8px; border-bottom:1px solid #f1f3f4; cursor:pointer; font-size:13px; } .lib div:hover { background:#e8f0fe; }
  </style>`;
  $("gArch").addEventListener("change", renderRuns);
  $("gSkBox").addEventListener("toggle", () => { if ($("gSkBox").open) renderSkills(); });
  window.addEventListener("beforeunload", (e) => { if (DIRTY) { e.preventDefault(); e.returnValue = ""; } });
}

export async function show(link) {
  const g = ++GEN;
  await loadLibs().catch(() => {});
  const [r, s] = await Promise.all([C.api({ action: "gabRuns" }), C.api({ action: "skillsGet", semester: C.sem() })]);
  if (g !== GEN) return;
  if (!r.ok) { say("gMsg", esc(C.errOf(r)), "err"); return; }
  RUNS = r.data.runs; SKILLS = s.ok ? s.data.skills : []; SKILL_SAVED = new Set(SKILLS.map((k) => k.id));
  $("gSkCount").textContent = `(${C.sem()}: ${SKILLS.filter((k) => !k.archived).length})`;
  renderRuns();
  if ($("gSkBox").open) renderSkills();
  const want = link ? link.run : RUN && RUN.run.id;
  if (want && RUNS.some((x) => x.id === want)) await openRun(want, link && link.q);
}

function renderRuns() {
  const arch = $("gArch").checked;
  const frac = (a, n) => n ? `<span class="${a >= n ? "ok" : a ? "warn" : "mini"}">${a}/${n}</span>` : `<span class="mini">—</span>`;
  $("gRuns").innerHTML = `<tr><th>Correção</th><th>tipo</th><th>barema</th><th>gabarito</th><th>competências</th><th>relatório</th></tr>` +
    RUNS.filter((r) => arch || !r.archived).map((r) => `<tr class="bkrow" data-id="${esc(r.id)}"${RUN && RUN.run.id === r.id ? ' style="background:#e8f0fe"' : ""}>
      <td>${esc(r.title)} <span class="mini">${esc(r.id)}</span>${r.available ? "" : ' <span class="pill tr">não disponibilizada</span>'}</td>
      <td class="num">${r.kind}</td><td class="num">${frac(r.withBareme, r.questions)}</td>
      <td class="num">${frac(r.withGabarito, r.questions)}</td><td class="num">${frac(r.withSkills, r.questions)}</td>
      <td class="num">${r.published === null ? "—" : r.published ? '<span class="pill">publicado</span>' : '<span class="pill off">oculto</span>'}</td></tr>`).join("");
  for (const tr of $("gRuns").querySelectorAll("tr[data-id]")) tr.onclick = () => openRun(tr.dataset.id);
}

async function openRun(id, qid) {
  if (DIRTY && !confirm("Há alterações não salvas nesta questão. Descartar?")) return;
  say("gMsg", "carregando…");
  const r = await C.api({ action: "gabRun", runId: id });
  if (!r.ok) { say("gMsg", esc(C.errOf(r)), "err"); return; }
  say("gMsg", "");
  RUN = r.data; STATS = {}; DIRTY = false;
  QI = Math.max(0, qid ? RUN.questions.findIndex((q) => q.id === qid) : 0);
  await signAssets(RUN.questions.map((q) => q.report && q.report.gabarito));
  renderRuns(); renderEditor();
  $("gEd").scrollIntoView({ behavior: "smooth", block: "start" });
}

// ---------- the question editor ----------
const Q = () => RUN && RUN.questions[QI];
function critChoice(q) {                         // key -> skill id | "redacao" | ""
  const out = {}, fb = q.report && q.report.feedback;
  for (const c of q.criteria) out[c.key] = "";
  for (const sk of (fb && fb.skills) || []) for (const k of sk.crit || []) if (k in out) out[k] = sk.id;
  if (fb && Array.isArray(fb.clareza)) { for (const k of fb.clareza) if (k in out && !out[k]) out[k] = "redacao"; }
  else {                                         // not chosen yet: the presentation criteria, as relatorios did
    for (const c of q.criteria) if (!out[c.key] && CLARITY.has(c.label)) out[c.key] = "redacao";
    if (fb && !q.criteria.some((c) => out[c.key] === "redacao") && "c6" in out && !out.c6) out.c6 = "redacao";
  }
  return out;
}
function skillOptions(q, sel) {
  const old = ((q.report && q.report.feedback && q.report.feedback.skills) || []).filter((k) => !SKILLS.some((s) => s.id === k.id));
  return `<option value="">— sem competência</option><option value="redacao"${sel === "redacao" ? " selected" : ""}>Redação / justificativa</option>` +
    SKILLS.filter((k) => !k.archived || k.id === sel).map((k) => `<option value="${esc(k.id)}"${k.id === sel ? " selected" : ""}>${esc(k.nome)}</option>`).join("") +
    old.map((k) => `<option value="${esc(k.id)}"${k.id === sel ? " selected" : ""}>${esc(k.nome)} (de um relatório antigo)</option>`).join("");
}
function qStatus(q) {
  const fb = q.report && q.report.feedback;
  return (q.criteria.length ? "B" : "·") + (q.report && String(q.report.gabarito || "").trim() ? "G" : "·") +
         (fb && (fb.skills || []).length ? "C" : "·");
}

function renderEditor() {
  const q = Q(), box = $("gEd");
  box.classList.remove("hidden");
  if (!q) { box.innerHTML = `<h2>${esc(RUN.run.title)}</h2><p class="mini">Esta correção ainda não tem questões.</p>`; return; }
  const exam = RUN.run.kind === "prova";
  const rep = q.report || {};
  const fb = rep.feedback || {};
  const numero = rep.numero ?? (q.position + 1);
  const titulo = rep.titulo || "";
  box.innerHTML = `
    <div class="row" style="margin-top:0;justify-content:space-between">
      <h2 style="margin:0">${esc(RUN.run.title)} <span class="mini">${esc(RUN.run.id)} · ${RUN.run.kind}</span></h2>
      <span><button class="ghost" id="gPdf">Baixar gabarito</button>
        <a class="navbtn" href="./correcao.html" target="_blank">📝 Correção</a></span>
    </div>
    <p class="mini" style="margin:4px 0 0">Legenda das questões: B = barema, G = gabarito, C = competências.</p>
    <div class="gq">${RUN.questions.map((x, i) => `<button data-i="${i}" class="${i === QI ? "on" : ""}">${esc(x.id)}<span class="st">${qStatus(x)}</span></button>`).join("")}</div>
    <div class="ged">
      <div>
        <div class="row" style="margin-top:0">
          <label style="flex:0 0 80px">Número<br><input id="gNum" type="number" min="0" max="999" value="${esc(numero)}" style="width:72px"></label>
          <label style="flex:1">Título<br><input id="gTit" class="w" value="${esc(titulo)}" placeholder="[4(c)] Desafio  ou  Indução forte"></label>
        </div>
        <p class="mini" style="margin:3px 0 0">"[4(c)] Desafio" aparece como "Questão 4(c) · Desafio"; sem colchetes, "Questão ${esc(numero)} · título".
          ${q.answers} ${q.answers === 1 ? "resposta" : "respostas"}.</p>
        <label class="f">Enunciado ${exam ? '<span class="mini">(resumo com os pontos, como no PDF de gabaritos; Markdown + LaTeX)</span>' : '<span class="mini">(vem da atividade)</span>'}</label>
        ${exam ? `<textarea id="gEnun" rows="3">${esc(q.prompt)}</textarea>` : `<div class="rp-enun" style="max-height:160px;overflow:auto">${rich(q.prompt)}</div>`}
        <label class="f">Gabarito <span class="mini">(${exam && isHtml(rep.gabarito) ? "HTML" : "Markdown + LaTeX: $…$, $$…$$"}; demonstrações concisas; uma linha "*Atenção:* …" vira o bloco amarelo)</span></label>
        <textarea id="gGab" rows="14" spellcheck="false">${esc(rep.gabarito || "")}</textarea>
        <div class="row" style="margin-top:6px">
          <label class="navbtn" style="cursor:pointer">Inserir imagem…<input type="file" id="gImg" accept=".svg,.png,.jpg,.jpeg,.webp" class="hidden"></label>
          <button class="ghost" id="gCopy">Copiar de outra questão…</button>
          <button class="ghost" id="gAten">Ajuda para a linha "Atenção"</button>
        </div>
        <div id="gCopyBox"></div>
        <div id="gAtenBox"></div>
        <label class="f">Orientações de correção <span class="mini">(para os corretores; não vão para o aluno)</span></label>
        <textarea id="gGuide" rows="2">${esc(q.guidance)}</textarea>
        <details style="margin-top:8px"><summary class="mini" style="cursor:pointer">Resposta de referência para a IA local (opcional)</summary>
          <textarea id="gRef" rows="3">${esc(q.reference)}</textarea></details>
      </div>
      <div><div class="prev" id="gPrev"></div></div>
    </div>

    <h3>Barema e competências</h3>
    <p class="mini" style="margin:0">Até 5 critérios binários; o último, de clareza/redação; cada descrição diz o que ganha o ponto.
      ↑ ↓ mudam a ordem (as teclas 1–9 da correção seguem essa ordem). Um critério apagado é desativado, nunca reaproveitado.</p>
    <div class="row" style="margin-top:6px">
      <button class="ghost" id="gModeT" style="padding:4px 10px">Tabela</button><button class="ghost" id="gModeX" style="padding:4px 10px">Texto</button>
    </div>
    <div id="gRubT"><table class="rub" id="gRub"><thead><tr><th style="width:22%">rótulo</th><th>o que ganha o ponto</th>
      <th style="width:64px">pontos</th><th style="width:26%">competência</th><th style="width:90px"></th></tr></thead><tbody></tbody></table></div>
    <div id="gRubX" class="hidden">
      <p class="mini">Um critério por linha: <code>pontos | rótulo | o que ganha o ponto</code>. Cada critério é reconhecido pelo rótulo
        (ou pela descrição); mudar os dois cria um critério novo. A competência é escolhida na tabela.</p>
      <textarea id="gRubTxt" rows="7" spellcheck="false" style="width:100%;font:13px ui-monospace,monospace"></textarea>
      <div id="gRubChk" class="mini"></div>
    </div>
    <div class="row">
      <button class="ghost" id="gAdd">+ critério</button>
      <button class="ghost" id="gEff">Calcular efeito</button>
      <span class="mini">Total: <b id="gTot">0</b> pontos</span>
    </div>
    <div id="gEffBox" class="eff mini"></div>
    <div class="row">
      <label><input type="checkbox" id="gBonus" ${fb.bonus ? "checked" : ""}> questão de bônus</label>
      <label style="flex:1">Para ir além <span class="mini">(opcional)</span>
        <input id="gAlem" class="w" value="${esc(exToText(fb.alem))}" placeholder="11: 8; @ilc-atividade17: 4"></label>
    </div>
    <div class="row"><button class="save" id="gSave">Salvar questão</button><span id="gSaveMsg" class="msg" style="margin:0"></span></div>`;

  for (const b of box.querySelectorAll(".gq button")) b.onclick = () => {
    if (DIRTY && !confirm("Há alterações não salvas nesta questão. Descartar?")) return;
    QI = +b.dataset.i; DIRTY = false; renderEditor();
  };
  const choice = critChoice(q);
  const tb = $("gRub").querySelector("tbody");
  for (const c of q.criteria) addRow(c, choice[c.key]);
  if (!q.criteria.length) addRow(null, "");
  RUB_MODE = "table"; showMode();
  const mark = () => { DIRTY = true; };
  for (const id of ["gNum", "gTit", "gEnun", "gGab", "gGuide", "gRef", "gBonus", "gAlem", "gRubTxt"]) {
    const e = $(id); if (e) { e.addEventListener("input", mark); e.addEventListener("change", mark); }
  }
  tb.addEventListener("input", mark); tb.addEventListener("change", mark);
  for (const id of ["gNum", "gTit", "gEnun", "gGab"]) { const e = $(id); if (e) e.addEventListener("input", schedulePreview); }
  tb.addEventListener("input", schedulePreview);
  $("gModeT").onclick = () => setMode("table"); $("gModeX").onclick = () => setMode("text");
  $("gRubTxt").oninput = () => { checkText(); schedulePreview(); };
  $("gAdd").onclick = () => { addRow(null, ""); DIRTY = true; };
  $("gEff").onclick = effect;
  $("gSave").onclick = save;
  $("gImg").onchange = uploadImage;
  CARET = -1;
  for (const ev of ["click", "keyup", "select"]) $("gGab").addEventListener(ev, () => { CARET = $("gGab").selectionStart; });
  $("gCopy").onclick = openLibrary;
  $("gAten").onclick = atencaoHelp;
  $("gPdf").onclick = printGabaritos;
  updateTotal(); renderPreview();
}

function addRow(c, skill) {
  const tb = $("gRub").querySelector("tbody"), q = Q();
  const tr = document.createElement("tr");
  tr.dataset.key = (c && c.key) || "";
  tr.innerHTML = `<td><input class="cl" value="${esc((c && c.label) || "")}"></td>
    <td><input class="cd" value="${esc((c && c.detail) || "")}"></td>
    <td><input class="cp pts" type="number" step="0.5" min="0" value="${c && c.points != null ? c.points : 1}"></td>
    <td><select class="cs">${skillOptions(q, skill || "")}</select></td>
    <td class="tools"><button class="ghost up" title="subir">↑</button><button class="ghost dn" title="descer">↓</button>
      <button class="x del" title="remover">×</button></td>`;
  tr.querySelector(".up").onclick = () => { if (tr.previousElementSibling) { tb.insertBefore(tr, tr.previousElementSibling); DIRTY = true; schedulePreview(); } };
  tr.querySelector(".dn").onclick = () => { if (tr.nextElementSibling) { tb.insertBefore(tr.nextElementSibling, tr); DIRTY = true; schedulePreview(); } };
  tr.querySelector(".del").onclick = () => { tr.remove(); DIRTY = true; updateTotal(); schedulePreview(); };
  tr.querySelector(".cp").oninput = updateTotal;
  tb.appendChild(tr);
}
function tableRows() {
  return [...$("gRub").querySelectorAll("tbody tr")].map((tr) => ({
    key: tr.dataset.key || "", label: tr.querySelector(".cl").value.trim(), detail: tr.querySelector(".cd").value.trim(),
    points: parseFloat(tr.querySelector(".cp").value) || 0, skill: tr.querySelector(".cs").value,
  })).filter((c) => c.key || c.label || c.detail);
}
// text mode, same rules as the old correcao.html editor (criteria keep their key by label, then description)
function parseText() {
  const errors = [], out = [];
  $("gRubTxt").value.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    const parts = line.includes("\t") ? line.split("\t") : line.split("|");
    if (parts.length < 2) { errors.push(`linha ${i + 1}: falta "|"`); return; }
    const pts = parseFloat(parts[0].trim().replace(",", "."));
    if (!Number.isFinite(pts) || pts < 0) { errors.push(`linha ${i + 1}: "${parts[0].trim()}" não é um número de pontos`); return; }
    const label = (parts[1] || "").trim(), detail = parts.slice(2).join(line.includes("\t") ? " " : "|").trim();
    if (!label) { errors.push(`linha ${i + 1}: falta o rótulo`); return; }
    out.push({ key: "", label, detail, points: pts, skill: "" });
  });
  const known = [...TEXT_BASE, ...Q().criteria.map((c) => ({ ...c, skill: "" }))].filter((c) => c.key);
  const taken = new Set();
  for (const pass of ["label", "detail"]) for (const c of out) {
    if (c.key) continue;
    const k = known.find((x) => !taken.has(x.key) && x[pass] && norm(x[pass]) === norm(c[pass]));
    if (k) { c.key = k.key; c.skill = k.skill || ""; taken.add(k.key); }
  }
  const seen = new Set();
  const dropped = known.filter((x) => !taken.has(x.key) && !seen.has(x.key) && seen.add(x.key)).map((x) => x.label);
  return { rows: out, errors, kept: out.filter((c) => c.key).length, fresh: out.filter((c) => !c.key).map((c) => c.label), dropped };
}
let TEXT_BASE = [];
function checkText() {
  const r = parseText();
  $("gTot").textContent = fmt(r.rows.reduce((a, c) => a + c.points, 0));
  $("gRubChk").innerHTML = r.errors.length ? `<span class="err">${r.errors.map(esc).join("<br>")}</span>`
    : `${r.rows.length} critérios · ${r.kept} mantidos` + (r.fresh.length ? ` · <b>novos:</b> ${r.fresh.map(esc).join(", ")}` : "") +
      (r.dropped.length ? ` · <b>serão desativados:</b> ${r.dropped.map(esc).join(", ")}` : "");
  return r;
}
function showMode() {
  const t = RUB_MODE === "text";
  $("gRubT").classList.toggle("hidden", t); $("gRubX").classList.toggle("hidden", !t); $("gAdd").classList.toggle("hidden", t);
  $("gModeT").style.background = t ? "" : "#e8f0fe"; $("gModeX").style.background = t ? "#e8f0fe" : "";
}
function setMode(m) {
  if (m === RUB_MODE) return;
  if (m === "text") {
    TEXT_BASE = tableRows();
    $("gRubTxt").value = TEXT_BASE.map((c) => `${fmt(c.points)} | ${c.label} | ${c.detail}`).join("\n");
    RUB_MODE = "text"; showMode(); checkText();
  } else {
    const r = checkText(); if (r.errors.length) return;
    $("gRub").querySelector("tbody").innerHTML = "";
    for (const c of r.rows) addRow(c, c.skill);
    if (!r.rows.length) addRow(null, "");
    RUB_MODE = "table"; showMode(); updateTotal();
  }
}
function currentRows() { return RUB_MODE === "text" ? parseText().rows : tableRows(); }
function updateTotal() { $("gTot").textContent = fmt(currentRows().reduce((a, c) => a + c.points, 0)); }

// ---------- live preview, in the report's layout ----------
let PT = 0;
function schedulePreview() { clearTimeout(PT); PT = setTimeout(renderPreview, 250); }
async function renderPreview() {
  const q = Q(); if (!q || !$("gPrev")) return;
  const exam = RUN.run.kind === "prova";
  const g = $("gGab").value;
  await signAssets([g]);
  const L = qLabel($("gNum").value, $("gTit").value);
  const rows = currentRows();
  const card = $("gPrev");
  card.innerHTML = `<div class="mini" style="margin-bottom:6px">Prévia — como no relatório do aluno</div>
    <div class="rp-qtitle">${esc(L.num)} · ${esc(L.tit)}</div>` +
    (!exam && q.prompt ? `<div class="rp-enun">${rich(q.prompt)}</div>` : "") +
    `<table class="rp-crit">${rows.map((c) => `<tr><td class="rp-mark">•</td><td><div class="rp-lab">${esc(c.label)}</div>` +
      (c.detail ? `<div class="rp-det">${esc(c.detail)}</div>` : "") + `</td><td class="rp-pts">${fmt(c.points)} pt${c.points > 1 ? "s" : ""}</td></tr>`).join("")}</table>`;
  if (g.trim()) {
    const box = document.createElement("div"); box.className = "rp-gab";
    const h = document.createElement("h3"); h.textContent = "Gabarito"; box.appendChild(h);
    const body = document.createElement("div"); body.innerHTML = gabHtml(g, RUN.run.kind);
    box.appendChild(body); card.appendChild(box); splitAtencao(body, card);
  } else card.insertAdjacentHTML("beforeend", `<p class="mini" style="margin-top:12px">(sem gabarito: o relatório não mostra o bloco "Gabarito")</p>`);
}

// ---------- images ----------
let CARET = -1;                  // last cursor position in the gabarito (-1 = never placed: append)
async function uploadImage(ev) {
  const f = ev.target.files && ev.target.files[0]; ev.target.value = "";
  if (!f) return;
  say("gSaveMsg", "enviando a imagem…");
  const b64 = await new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(",")[1]); r.readAsDataURL(f); });
  const r = await C.api({ action: "gabAsset", runId: RUN.run.id, name: f.name, dataBase64: b64 });
  if (!r.ok) { say("gSaveMsg", esc(C.errOf(r)), "err"); return; }
  if (r.data.url) SIGNED[r.data.path] = r.data.url;
  const ta = $("gGab"), ref = `{{asset:${r.data.path}}}`;
  const snippet = RUN.run.kind === "prova" && isHtml(ta.value) ? `<p class="tree"><img src="${ref}" alt=""></p>` : `![](${ref})`;
  const at = CARET >= 0 ? Math.min(CARET, ta.value.length) : ta.value.length;   // where the cursor was, else at the end
  const pre = ta.value.slice(0, at), sep = pre && !pre.endsWith("\n") ? "\n\n" : "";
  ta.value = pre + sep + snippet + "\n\n" + ta.value.slice(at).replace(/^\n+/, "");
  DIRTY = true; say("gSaveMsg", "imagem inserida (salve a questão)", "ok"); renderPreview();
}

// ---------- copy from another question (any correction, any semester) ----------
async function openLibrary() {
  const box = $("gCopyBox");
  if (box.innerHTML) { box.innerHTML = ""; return; }
  box.innerHTML = `<p class="mini">carregando…</p>`;
  if (!LIB) { const r = await C.api({ action: "gabLibrary" }); if (!r.ok) { box.innerHTML = `<p class="err">${esc(C.errOf(r))}</p>`; return; } LIB = r.data.questions; }
  box.innerHTML = `<div class="help"><input id="gLibQ" placeholder="buscar por correção ou título" style="width:100%">
    <div class="row" style="margin-top:6px"><label><input type="checkbox" id="gLibG" checked> gabarito</label>
      <label><input type="checkbox" id="gLibB" checked> barema</label>${RUN.run.kind === "prova" ? '<label><input type="checkbox" id="gLibE"> enunciado</label>' : ""}
      <label><input type="checkbox" id="gLibT"> título</label></div>
    <div class="lib" id="gLib"></div></div>`;
  const draw = () => {
    const t = norm($("gLibQ").value);
    const list = LIB.filter((x) => !(x.runId === RUN.run.id && x.id === Q().id) && (x.hasGab || x.nCrit))
      .filter((x) => !t || norm(`${x.runTitle} ${x.runId} ${x.titulo} ${x.id}`).includes(t)).slice(0, 150);
    $("gLib").innerHTML = list.map((x, i) => `<div data-i="${LIB.indexOf(x)}"><b>${esc(x.runTitle)}</b> · ${esc(x.id)} ${esc(x.titulo || "")}
      <span class="mini">${x.hasGab ? "gabarito" : ""}${x.hasGab && x.nCrit ? " + " : ""}${x.nCrit ? x.nCrit + " critérios" : ""}</span></div>`).join("") ||
      `<p class="mini" style="padding:6px">nada encontrado</p>`;
    for (const d of $("gLib").querySelectorAll("div[data-i]")) d.onclick = () => copyFrom(LIB[+d.dataset.i]);
  };
  $("gLibQ").oninput = draw; draw();
}
async function copyFrom(x) {
  const r = await C.api({ action: "gabRun", runId: x.runId });
  if (!r.ok) { say("gSaveMsg", esc(C.errOf(r)), "err"); return; }
  const src = r.data.questions.find((q) => q.id === x.id); if (!src) return;
  const want = (id) => $(id) && $(id).checked;
  const done = [];
  if (want("gLibG") && src.report && src.report.gabarito) { $("gGab").value = src.report.gabarito; done.push("gabarito"); await signAssets([src.report.gabarito]); }
  if (want("gLibE") && src.prompt && $("gEnun")) { $("gEnun").value = src.prompt; done.push("enunciado"); }
  if (want("gLibT") && src.report) { $("gTit").value = src.report.titulo; done.push("título"); }
  if (want("gLibB") && src.criteria.length) {
    // copied criteria are NEW criteria here (new keys at save); same label = same row kept
    if (RUB_MODE === "text") { if (checkText().errors.length) return; setMode("table"); }
    const choice = critChoice(src), mine = tableRows();
    $("gRub").querySelector("tbody").innerHTML = "";
    for (const c of src.criteria) {
      const same = mine.find((m) => m.key && norm(m.label) === norm(c.label));
      const sk = SKILLS.some((k) => k.id === choice[c.key]) || choice[c.key] === "redacao" ? choice[c.key] : "";
      addRow({ key: same ? same.key : "", label: c.label, detail: c.detail, points: c.points }, sk);
    }
    done.push("barema");
  }
  $("gCopyBox").innerHTML = "";
  DIRTY = true; updateTotal(); renderPreview();
  say("gSaveMsg", done.length ? `copiado: ${done.join(", ")} (de ${esc(x.runTitle)} · ${esc(x.id)}) — confira e salve` : "nada a copiar", done.length ? "ok" : "warn");
}

// ---------- graded answers: "Atenção" helper + barème effect ----------
async function stats(q) {
  if (!STATS[q.id]) {
    const r = await C.api({ action: "gabStats", runId: RUN.run.id, questionId: q.id });
    if (!r.ok) throw new Error(C.errOf(r));
    STATS[q.id] = r.data.items;
  }
  return STATS[q.id];
}
async function atencaoHelp() {
  const box = $("gAtenBox");
  if (box.innerHTML) { box.innerHTML = ""; return; }
  const q = Q();
  let items; try { items = await stats(q); } catch (e) { box.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
  const graded = items.filter((it) => it.dec);
  if (!graded.length) { box.innerHTML = `<div class="help">Nenhuma resposta corrigida ainda.</div>`; return; }
  const rate = q.criteria.map((c) => ({ c, n: graded.filter((it) => it.dec.criteria[c.key] && it.dec.criteria[c.key].met === true).length }))
    .sort((a, b) => a.n / graded.length - b.n / graded.length);
  const worst = rate[0];
  const notes = graded.filter((it) => !(it.dec.criteria[worst.c.key] && it.dec.criteria[worst.c.key].met === true) && it.dec.comment.trim())
    .map((it) => it.dec.comment.trim()).slice(0, 8);
  box.innerHTML = `<div class="help">Só para você (nada disto vai para o aluno). Entre ${graded.length} respostas corrigidas,
    o critério <b>menos atendido</b> foi <b>${esc(worst.c.label)}</b> (${Math.round(100 * worst.n / graded.length)}%).
    ${rate.slice(1, 3).map((x) => `Depois: ${esc(x.c.label)} (${Math.round(100 * x.n / graded.length)}%).`).join(" ")}
    ${notes.length ? `<br>Comentários dos corretores nessas respostas:<ul>${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}
    <span class="mini">Se houver um ponto preciso, escreva-o no gabarito como "*Atenção:* …" (uma frase).</span></div>`;
}
async function effect() {
  const q = Q(), box = $("gEffBox");
  let items; try { items = await stats(q); } catch (e) { box.innerHTML = `<span class="err">${esc(e.message)}</span>`; return; }
  if (RUB_MODE === "text" && checkText().errors.length) return;
  const rows = currentRows();
  const oldPts = Object.fromEntries(q.criteria.map((c) => [c.key, c.points]));
  const newPts = Object.fromEntries(rows.filter((c) => c.key).map((c) => [c.key, c.points]));
  const price = (pts, v) => Object.keys(pts).reduce((a, k) => a + (v && v[k] && v[k].met === true ? pts[k] : 0), 0);
  const avg = (xs) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
  const dec = { b: [], a: [], up: 0, down: 0 }, pen = { b: [], a: [], ch: 0 };
  let noProp = 0; const met = {}, base = {};
  for (const it of items) {
    const v = it.dec ? it.dec.criteria : it.prop;
    if (v) for (const c of rows) { if (!c.key) continue; base[c.key] = (base[c.key] || 0) + 1; if (v[c.key] && v[c.key].met === true) met[c.key] = (met[c.key] || 0) + 1; }
    if (it.dec) {
      const now = it.dec.score, est = Math.max(0, now + price(newPts, v) - price(oldPts, v));
      dec.b.push(now); dec.a.push(est); if (est > now + 1e-9) dec.up++; else if (est < now - 1e-9) dec.down++;
    } else if (it.prop) { const b = price(oldPts, v), a = price(newPts, v); pen.b.push(b); pen.a.push(a); if (Math.abs(a - b) > 1e-9) pen.ch++; }
    else noProp++;
  }
  const oldMax = q.criteria.reduce((a, c) => a + c.points, 0), newMax = rows.reduce((a, c) => a + c.points, 0);
  const pct = (k) => base[k] ? Math.round(100 * (met[k] || 0) / base[k]) + "%" : "—";
  box.innerHTML = `<b>Efeito nesta questão</b> (nada é salvo por este cálculo) · total ${fmt(oldMax)} → ${fmt(newMax)} pontos<br>` +
    (dec.b.length ? `Já corrigidas (${dec.b.length}): média ${fmt(avg(dec.b))} → ${fmt(avg(dec.a))} · ${C.pl(dec.up, "subiria", "subiriam")} · ` +
      `${C.pl(dec.down, "desceria", "desceriam")} — <b>as notas dadas não mudam ao salvar</b>; é só a comparação.<br>` : "Nenhuma resposta corrigida ainda.<br>") +
    (pen.b.length ? `Pendentes com proposta (${pen.b.length}): média ${fmt(avg(pen.b))} → ${fmt(avg(pen.a))} · ${C.pl(pen.ch, "muda", "mudam")} — re-precificadas ao salvar.<br>` : "") +
    (noProp ? `Pendentes sem proposta: ${noProp} (sem efeito).<br>` : "") +
    `<table><tr><th>critério</th><th>pontos</th><th>atendido</th></tr>` +
    rows.map((c) => `<tr><td>${esc(c.label)}${c.key ? "" : " <i>(novo)</i>"}</td><td>${fmt(c.points)}</td><td>${c.key ? pct(c.key) : "—"}</td></tr>`).join("") + `</table>`;
}

// ---------- save: barème (correction function) then the report side (preparo) ----------
async function save() {
  const q = Q(), exam = RUN.run.kind === "prova";
  if (RUB_MODE === "text" && checkText().errors.length) { say("gSaveMsg", "Corrija as linhas do barema indicadas.", "err"); return; }
  const rows = currentRows();
  const stamp = Date.now().toString(36);
  rows.forEach((c, i) => { if (!c.key) c.key = `c${i + 1}_${stamp}`; });
  if (new Set(rows.map((c) => c.key)).size !== rows.length) { say("gSaveMsg", "Critérios repetidos.", "err"); return; }
  if (rows.some((c) => !c.label)) { say("gSaveMsg", "Todo critério precisa de um rótulo.", "err"); return; }
  const alem = textToEx($("gAlem").value);
  if (alem.errors.length) { say("gSaveMsg", `"Para ir além" não entendido: ${esc(alem.errors.join("; "))} (use 11: 8; @ilc-atividade17: 4)`, "err"); return; }
  const titulo = $("gTit").value.trim();
  if (!titulo) { say("gSaveMsg", "Falta o título.", "err"); return; }
  say("gSaveMsg", "salvando…");
  const same = rows.length === q.criteria.length && rows.every((c, i) => {
    const o = q.criteria[i]; return o.key === c.key && o.label === c.label && o.detail === c.detail && o.points === c.points;
  });
  if (!same) {
    const r = await C.apiCorr({ action: "saveRubric", runId: RUN.run.id, questionId: q.id,
      criteria: rows.map(({ key, label, detail, points }) => ({ key, label, detail, points })) });
    if (!r.ok) { say("gSaveMsg", "Barema: " + esc(C.errOf(r)), "err"); return; }
  }
  const critSkills = Object.fromEntries(rows.map((c) => [c.key, c.skill || ""]));
  const r2 = await C.api({ action: "gabSave", runId: RUN.run.id, questionId: q.id, semester: C.sem(),
    numero: parseInt($("gNum").value, 10) || 0, titulo, gabarito: $("gGab").value,
    enunciado: exam ? $("gEnun").value : undefined, guidance: $("gGuide").value, reference: $("gRef").value,
    bonus: $("gBonus").checked, alem: alem.ex, critSkills });
  if (!r2.ok) { say("gSaveMsg", esc(C.errOf(r2)), "err"); return; }
  DIRTY = false;
  const keep = QI;
  const rr = await C.api({ action: "gabRun", runId: RUN.run.id });
  if (rr.ok) { RUN = rr.data; QI = keep; }
  delete STATS[q.id];
  const runs = await C.api({ action: "gabRuns" }); if (runs.ok) RUNS = runs.data.runs;
  renderRuns(); renderEditor();
  const unmapped = rows.filter((c) => !c.skill).length;
  say("gSaveMsg", `✓ salvo${same ? "" : " (barema atualizado: pendentes re-precificadas)"}` +
    (unmapped ? ` — ${C.pl(unmapped, "critério sem competência", "critérios sem competência")}` : ""), unmapped ? "warn" : "ok");
}

// ---------- "Baixar gabarito": the current model (heading, statement with points, gabarito) ----------
async function printGabaritos() {
  if (DIRTY && !confirm("Há alterações não salvas nesta questão; o PDF usa o que está salvo. Continuar?")) return;
  const qs = [...RUN.questions].sort((a, b) => ((a.report && a.report.numero) ?? a.position) - ((b.report && b.report.numero) ?? b.position) || a.position - b.position);
  await signAssets(qs.map((q) => q.report && q.report.gabarito));
  const exam = RUN.run.kind === "prova";
  const body = qs.map((q) => {
    const rep = q.report || {}, L = qLabel(rep.numero ?? q.position + 1, rep.titulo || q.id);
    const pts = q.criteria.reduce((a, c) => a + c.points, 0);
    // "1(a) (3 pts) statement" — the label is not repeated when the statement already starts with it
    const st = q.prompt.trim().replace(new RegExp("^" + L.short.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[.)]?\\s*"), "");
    const en = exam ? (st ? rich(`${L.short} (${fmt(pts)} pts) ${st}`) : `<p>${esc(L.short)} (${fmt(pts)} pts) ${esc(L.tit)}</p>`)
                    : rich(q.prompt);
    return `<h2>${esc(L.short)}${L.tit && !exam ? " · " + esc(L.tit) : ""}</h2><div class="enun">${en}</div>` +
      (String(rep.gabarito || "").trim() ? `<div class="rp-gab">${gabHtml(rep.gabarito, RUN.run.kind)}</div>` : `<p class="miss">(sem gabarito)</p>`);
  }).join("\n");
  const w = window.open("", "_blank");
  if (!w) { say("gSaveMsg", "O navegador bloqueou a janela de impressão.", "err"); return; }
  w.document.write(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>${esc(RUN.run.title)} — gabaritos</title>
    <link rel="stylesheet" href="${new URL("lib/katex/katex.min.css", location.href).href}">
    <style>@page{size:A4;margin:14mm} body{font-family:'DejaVu Sans',system-ui,sans-serif;font-size:9.6pt;color:#222;max-width:190mm;margin:0 auto}
    h1{font-size:15pt;color:#2c5580;margin:0 0 4mm} h2{font-size:11pt;margin:6mm 0 1.5mm}
    .enun{color:#555;font-style:italic;font-size:9pt;margin:0 0 1.5mm} .enun p{margin:0 0 1mm}
    .rp-gab{background:#eef3f7;border-left:4px solid #3b6ea5;padding:2.5mm 4mm;line-height:1.42;break-inside:avoid;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    .rp-gab p{margin:1mm 0} .rp-gab ul{margin:1mm 0;padding-left:6mm} .lei{color:#6b6b6b;font-size:8.6pt} .rp-gab img{max-width:100%}
    .rp-gab .tree{text-align:center} .rp-gab .tree img{max-width:150mm} .miss{color:#b3261e}</style></head>
    <body><h1>${esc(RUN.run.title)} — gabaritos</h1>${body}
    <script>window.onload=()=>setTimeout(()=>print(),300)<\/script></body></html>`);
  w.document.close();
}

// ---------- the semester's skills catalog ----------
function renderSkills() {
  const box = $("gSk");
  if (!SKILLS.length) {
    box.innerHTML = `<p class="mini">Nenhuma competência em ${esc(C.sem())}.</p>
      <div class="row"><button id="gSkImp">Importar as competências dos relatórios já feitos</button>
      <button class="ghost" id="gSkNew">Começar do zero</button></div>`;
    $("gSkImp").onclick = async () => {
      say("gSkMsg", "importando…");
      const r = await C.api({ action: "skillsImport", semester: C.sem() });
      if (!r.ok) { say("gSkMsg", esc(C.errOf(r)), "err"); return; }
      say("gSkMsg", `✓ ${C.pl(r.data.imported, "competência importada", "competências importadas")}`, "ok");
      await reloadSkills();
    };
    $("gSkNew").onclick = () => { SKILLS = [{ id: "", nome: "", ex: [], archived: false }]; drawSkillTable(); };
    return;
  }
  drawSkillTable();
}
function drawSkillTable() {
  $("gSk").innerHTML = `<table class="t sk" id="gSkT"><tr><th style="width:15%">id</th><th style="width:35%">competência</th><th>exercícios</th><th>arquivada</th><th></th></tr>` +
    SKILLS.map((k, i) => `<tr data-i="${i}" class="${k.archived ? "arch" : ""}"><td><input class="si" value="${esc(k.id)}" ${k.id && SKILL_SAVED.has(k.id) ? "readonly title=\"o id não muda (relatórios o usam)\"" : ""}></td>
      <td><input class="sn" value="${esc(k.nome)}"></td><td><input class="se" value="${esc(exToText(k.ex))}"></td>
      <td style="text-align:center"><input type="checkbox" class="sa" ${k.archived ? "checked" : ""}></td>
      <td style="white-space:nowrap"><button class="x up">↑</button><button class="x dn">↓</button></td></tr>`).join("") + `</table>
    <div class="row"><button class="ghost" id="gSkAdd">+ competência</button><button class="save" id="gSkSave">Salvar competências</button></div>`;
  for (const tr of $("gSkT").querySelectorAll("tr[data-i]")) {
    const i = +tr.dataset.i;
    tr.querySelector(".up").onclick = () => { readSkillTable(); if (i > 0) { [SKILLS[i - 1], SKILLS[i]] = [SKILLS[i], SKILLS[i - 1]]; drawSkillTable(); } };
    tr.querySelector(".dn").onclick = () => { readSkillTable(); if (i < SKILLS.length - 1) { [SKILLS[i + 1], SKILLS[i]] = [SKILLS[i], SKILLS[i + 1]]; drawSkillTable(); } };
  }
  $("gSkAdd").onclick = () => { readSkillTable(); SKILLS.push({ id: "", nome: "", ex: [], archived: false }); drawSkillTable(); };
  $("gSkSave").onclick = saveSkills;
}
let SKILL_SAVED = new Set();
function readSkillTable() {
  const errs = [];
  SKILLS = [...$("gSkT").querySelectorAll("tr[data-i]")].map((tr) => {
    const t = textToEx(tr.querySelector(".se").value);
    if (t.errors.length) errs.push(`${tr.querySelector(".sn").value || tr.querySelector(".si").value}: ${t.errors.join("; ")}`);
    return { id: tr.querySelector(".si").value.trim(), nome: tr.querySelector(".sn").value.trim(), ex: t.ex, archived: tr.querySelector(".sa").checked };
  }).filter((k) => k.id || k.nome);
  return errs;
}
async function saveSkills() {
  const errs = readSkillTable();
  if (errs.length) { say("gSkMsg", "Exercícios não entendidos — " + esc(errs.join(" | ")), "err"); return; }
  say("gSkMsg", "salvando…");
  const r = await C.api({ action: "skillsSave", semester: C.sem(), skills: SKILLS });
  if (!r.ok) { say("gSkMsg", esc(C.errOf(r)), "err"); return; }
  say("gSkMsg", "✓ competências salvas (os relatórios mudam quando cada questão for salva de novo)", "ok");
  await reloadSkills();
}
async function reloadSkills() {
  const s = await C.api({ action: "skillsGet", semester: C.sem() });
  SKILLS = s.ok ? s.data.skills : [];
  SKILL_SAVED = new Set(SKILLS.map((k) => k.id));
  $("gSkCount").textContent = `(${C.sem()}: ${SKILLS.filter((k) => !k.archived).length})`;
  renderSkills();
  if (RUN && Q() && !DIRTY) renderEditor();
}
