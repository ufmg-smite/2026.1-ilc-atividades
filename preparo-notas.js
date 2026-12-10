// ============================================================
//  preparo.html — aba "Notas e arquivo" (ES module, loaded on first use).
//    Regras:     which correction is which exam, weights, classes in the semester, which
//                activities count and on which class day.
//    Notas:      the final grade of each student, recomputed from the corrections, the
//                attendance (aba Presença) and the activities; per-student bonus; the
//                secretaria CSV; histogram.
//    Alterações: grades changed after the report was published (from the stored dates).
//    Arquivo:    space used; one zip per correction and per activity.
//  Rules: notas-logic.js. Zips: export-zip.js.
// ============================================================
import * as N from "./notas-logic.js";

let C = null, D = null, G = null, CFG = null, RES = null, GEN = 0, VIEW = "notas", DIRTY = false;
const SUBMIT_URL = "https://rftveyvbitiysymutdir.supabase.co/functions/v1/submit";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const say = (id, t, cls) => { const e = $(id); if (e) { e.className = "msg " + (cls || ""); e.innerHTML = t || ""; } };
const br = (d) => (d ? `${d.slice(8, 10)}/${d.slice(5, 7)}` : "—");
const brAt = (iso) => (iso ? new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—");
const num = (x) => String(x).replace(".", ",");
const MB = (b) => (b / 1048576).toLocaleString("pt-BR", { maximumFractionDigits: 1 }) + " MB";

export function init(ctx) {
  C = ctx;
  C.root.innerHTML = `
  <div class="card">
    <h2>Notas e arquivo</h2>
    <p class="sub">Notas finais recalculadas a partir das correções, da presença e das atividades, a cada abertura.
      Nada aqui altera uma correção. Fica salvo só o que você escolhe nas Regras e os bônus.</p>
    <div class="pnav" id="ntNav">
      <button data-v="regras">Regras</button><button data-v="notas">Notas</button>
      <button data-v="alt">Alterações após publicação</button><button data-v="arq">Arquivo</button>
    </div>
    <div id="ntMsg" class="msg"></div>
  </div>
  <div id="ntPane"></div>
  <style>
    .pnav { display:flex; gap:6px; flex-wrap:wrap; margin-top:10px; }
    .pnav button { background:#fff; color:#202124; border:1px solid #dadce0; padding:6px 12px; font-size:13px; }
    .pnav button.on { border-color:#1a73e8; background:#e8f0fe; color:#1a73e8; font-weight:600; }
    table.nt { border-collapse:collapse; font-size:12.5px; width:100%; }
    table.nt th, table.nt td { border-bottom:1px solid #f1f3f4; padding:3px 6px; text-align:center; white-space:nowrap; }
    table.nt th { position:sticky; top:0; background:#f8f9fa; font-size:12px; color:#5f6368; font-weight:600; }
    table.nt td.nm { text-align:left; max-width:280px; overflow:hidden; text-overflow:ellipsis; }
    table.nt td.l { text-align:left; }
    table.nt input.bn { width:56px; padding:2px 4px; font-size:12.5px; text-align:right; }
    table.nt .dim { color:#9aa0a6; }
    .rA { color:#188038; font-weight:600; } .rR { color:#d93025; font-weight:600; } .rE { color:#b06000; font-weight:600; } .rP { color:#5f6368; }
    .hist { display:flex; align-items:flex-end; gap:2px; height:130px; margin-top:12px; padding-bottom:2px; border-bottom:1px solid #dadce0; max-width:620px; }
    .hist div { flex:1; background:#1a73e8; border-radius:4px 4px 0 0; position:relative; min-height:0; }
    .hist div span { position:absolute; top:-16px; left:0; right:0; text-align:center; font-size:11px; color:#5f6368; }
    .hist div.lo { background:#8ab4f8; }
    .hlab { display:flex; gap:2px; max-width:620px; } .hlab span { flex:1; text-align:center; font-size:11px; color:#5f6368; }
    .meter { height:10px; background:#e8eaed; border-radius:5px; overflow:hidden; max-width:420px; margin-top:6px; }
    .meter div { height:100%; background:#1a73e8; } .meter.hi div { background:#d93025; }
  </style>`;
  C.root.querySelectorAll("#ntNav button").forEach((b) => b.addEventListener("click", () => { VIEW = b.dataset.v; render(); }));
}

export async function show() {
  const g = ++GEN;
  if (!C.sem()) { $("ntPane").innerHTML = ""; say("ntMsg", "Escolha o semestre na aba Turma.", "warn"); return; }
  say("ntMsg", "Carregando notas e presença…");
  const [r, pres] = await Promise.all([
    C.api({ action: "notasGet", semester: C.sem() }),
    C.presenca().then((P) => P.loadGrid({ api: C.api, sem: C.sem, roster: C.roster })).catch((e) => ({ error: e.message })),
  ]);
  if (g !== GEN) return;
  if (!r.ok) { say("ntMsg", esc(C.errOf(r)), "err"); return; }
  D = r.data; G = pres.error ? null : pres;
  CFG = D.config ? structuredClone(D.config) : defaults();
  DIRTY = false;
  say("ntMsg", pres.error ? `Presença indisponível (${esc(pres.error)}): faltas e atividades não podem ser calculadas.` : "", pres.error ? "err" : "");
  recompute(); render();
}

function defaults() {
  const acts = {};
  for (const a of D.activities) acts[a.id] = !!a.day && a.done.length > 0;
  return { runs: N.guessRuns(D.exams), weights: { prova: 0.3, ativ: 0.1 }, activities: acts, activityDays: {}, bonus: {}, aulas: 0 };
}
function recompute() {
  RES = N.computeAll({ exams: D.exams, cfg: CFG, students: C.roster() || [], grid: G?.grid || null, activities: D.activities });
}
async function save(what) {
  const r = await C.api({ action: "notasSave", semester: C.sem(), config: CFG });
  if (!r.ok) { say("ntMsg", esc(C.errOf(r)), "err"); return false; }
  CFG = r.data.config; DIRTY = false; recompute();
  say("ntMsg", `✓ ${what} salvo(s).`, "ok"); return true;
}

function render() {
  if (!D) return;
  C.root.querySelectorAll("#ntNav button").forEach((b) => b.classList.toggle("on", b.dataset.v === VIEW));
  ({ regras: renderRegras, notas: renderNotas, alt: renderAlt, arq: renderArq })[VIEW]();
}

// ---------------- Regras ----------------
function renderRegras() {
  const dates = G ? G.grid.dates : [];
  const opt = (sel) => `<option value="">—</option>` + D.exams.map((e) =>
    `<option value="${esc(e.id)}" ${e.id === sel ? "selected" : ""}>${esc(e.title)} (${esc(e.id)})</option>`).join("");
  const exInfo = (id) => {
    const e = D.exams.find((x) => x.id === id); if (!e) return "";
    const inc = Object.values(e.grades).filter((v) => v === "incompleta").length;
    return `${Object.keys(e.grades).length} aluno(s)` + (e.published_at ? `, relatório publicado em ${brAt(e.published_at)}` : ", relatório não publicado") +
      (inc ? `, <span class="warn">${inc} correção(ões) incompleta(s)</span>` : "") + (e.unlinked ? `, <span class="warn">${e.unlinked} item(ns) sem matrícula</span>` : "");
  };
  $("ntPane").innerHTML = `<div class="card">
    <h3>Provas</h3>
    <table class="t">${N.SLOTS.map((k) => `<tr><td style="width:130px">${N.SLOT_LABEL[k]}</td>
      <td><select data-slot="${k}">${opt(CFG.runs?.[k])}</select></td><td class="mini">${exInfo(CFG.runs?.[k])}</td></tr>`).join("")}</table>
    <p class="mini">A substitutiva só entra no lugar de uma prova que o aluno não fez (nunca de uma nota baixa).
      Exame especial: nota final = maior entre a nota do semestre e o mínimo entre a nota do exame e ${N.TH.EE_CAP}.</p>
    <h3>Pesos e faltas</h3>
    <div class="row">
      <label>Peso de cada prova <input id="ntWp" type="number" step="0.01" min="0" max="1" style="width:80px" value="${CFG.weights?.prova ?? 0.3}"></label>
      <label>Peso das atividades <input id="ntWa" type="number" step="0.01" min="0" max="1" style="width:80px" value="${CFG.weights?.ativ ?? 0.1}"></label>
      <label>Aulas no semestre <input id="ntAulas" type="number" min="0" max="300" style="width:80px" value="${CFG.aulas || ""}"></label>
    </div>
    <p class="mini">Nota do semestre = peso × (P1 + P2 + P3) + peso × atividades + bônus, arredondada ao inteiro mais próximo.
      Reprovado por frequência: faltas acima de 25% das aulas. “Aulas no semestre” = todas as aulas dadas, incluindo dias de prova e
      aulas sem lista escaneada (2026/2: 30). Há ${G ? G.grid.N : "?"} dia(s) com lista na aba Presença.</p>
    <h3>Atividades</h3>
    <p class="mini">Nota de atividades = atividades enviadas nos dias em que o aluno estava presente (P) ÷ dias presentes com atividade que conta.
      O dia da aula é sugerido: entre os dias com lista de presença, aquele em que mais alunos enviaram pela primeira vez.</p>
    <div class="scroll"><table class="t">
      <tr><th>Conta</th><th>Atividade</th><th>Enviaram</th><th>Dia da aula</th><th>Primeiros envios por dia</th></tr>
      ${D.activities.map((a) => {
        const day = RES.dayOf[a.id], has = dates.includes(day);
        const fd = Object.entries(a.firstDays || {}).sort().map(([d, n]) => `${br(d)}: ${n}`).join(" · ");
        return `<tr><td><input type="checkbox" data-act="${esc(a.id)}" ${(CFG.activities?.[a.id] ?? true) ? "checked" : ""}></td>
          <td>${esc(a.title)} <span class="mini">${esc(a.id)}</span></td><td class="num">${a.done.length}</td>
          <td><select data-day="${esc(a.id)}">${(has ? [] : [`<option value="">${day ? br(day) + " (sem lista)" : "—"}</option>`]).join("")}
            ${dates.map((d) => `<option value="${d}" ${d === day ? "selected" : ""}>${br(d)}</option>`).join("")}</select></td>
          <td class="mini">${esc(fd)}</td></tr>`;
      }).join("")}
    </table></div>
    <div class="row"><button class="save" id="ntSaveR">Salvar regras</button><span class="mini">${D.configAt ? `Salvo por ${esc(D.configBy)} em ${brAt(D.configAt)}.` : "Ainda não salvo: valores sugeridos."}</span></div>
  </div>`;
  const upd = () => { DIRTY = true; recompute(); };
  C.root.querySelectorAll("select[data-slot]").forEach((s) => s.addEventListener("change", () => { CFG.runs[s.dataset.slot] = s.value; upd(); renderRegras(); }));
  $("ntWp").addEventListener("change", (e) => { CFG.weights.prova = Number(e.target.value); upd(); });
  $("ntWa").addEventListener("change", (e) => { CFG.weights.ativ = Number(e.target.value); upd(); });
  $("ntAulas").addEventListener("change", (e) => { CFG.aulas = Number(e.target.value) || 0; upd(); });
  C.root.querySelectorAll("input[data-act]").forEach((c) => c.addEventListener("change", () => { (CFG.activities ||= {})[c.dataset.act] = c.checked; upd(); }));
  C.root.querySelectorAll("select[data-day]").forEach((s) => s.addEventListener("change", () => {
    CFG.activityDays ||= {};
    if (s.value) CFG.activityDays[s.dataset.day] = s.value; else delete CFG.activityDays[s.dataset.day];
    upd();
  }));
  $("ntSaveR").addEventListener("click", () => save("Regras"));
}

// ---------------- Notas ----------------
const RCLS = { APROVADO: "rA", REPROVADO: "rR", "REPROVADO POR FREQUÊNCIA": "rR", ESPECIAL: "rE", PENDENTE: "rP" };
function cell(x, k, used) {
  if (x == null) return `<td class="dim">—</td>`;
  if (x === "incompleta") return `<td class="warn" title="correção incompleta">…</td>`;
  return `<td${used === k ? ' title="usada no lugar da prova não feita"' : ""}>${x}${used === k ? "*" : ""}</td>`;
}
const tail = (x) => `<td class="tl">${x.r.semester}</td><td class="tl"><b>${x.r.final}</b></td><td class="tl ${RCLS[x.r.result] || ""}">${esc(x.r.result)}</td>`;
function renderNotas() {
  const rows = RES.rows.filter((x) => x.st.status === "ativo"), other = RES.rows.length - rows.length;
  const cnt = {}; for (const x of rows) cnt[x.r.result] = (cnt[x.r.result] || 0) + 1;
  const pend = rows.filter((x) => x.r.result === "PENDENTE").length;
  const bins = N.histogram(rows.map((x) => x.r.final)), mx = Math.max(1, ...bins.map((b) => b.n));
  const warn = [];
  if (!CFG.runs?.p1 && !CFG.runs?.p2 && !CFG.runs?.p3) warn.push("Nenhuma prova escolhida (aba Regras).");
  if (!(CFG.aulas > 0)) warn.push("Preencha “Aulas no semestre” (aba Regras): sem esse número a frequência não é avaliada.");
  if (DIRTY) warn.push("Regras alteradas e não salvas.");
  if (!D.configAt) warn.push("Regras ainda não salvas: valores sugeridos.");
  if (G?.pendingDays) warn.push(`${G.pendingDays} dia(s) de presença sem data (aba Presença): ainda não contam.`);
  if (RES.noList.length) warn.push(`Atividade(s) sem lista de presença no dia: ${RES.noList.map(esc).join(", ")} (não contam).`);
  for (const k of N.SLOTS) { const e = D.exams.find((x) => x.id === CFG.runs?.[k]); if (e?.unlinked) warn.push(`${N.SLOT_LABEL[k]}: ${e.unlinked} item(ns) sem matrícula (aba Provas, identidades).`); }
  if (pend) warn.push(`${pend} aluno(s) com correção incompleta (PENDENTE).`);
  $("ntPane").innerHTML = `<div class="card">
    <h3>Notas finais</h3>
    ${warn.map((w) => `<p class="mini warn">${w}</p>`).join("")}
    <p class="sub">${rows.length} aluno(s) ativos${other ? ` (+${other} trancado/cancelado, fora do CSV)` : ""}:
      ${Object.entries(cnt).map(([k, n]) => `<span class="${RCLS[k] || ""}">${n} ${k.toLowerCase()}</span>`).join(" · ")}.
      “Especial” = entre ${N.TH.LOW} e ${N.TH.PASS - 1}, sem exame especial. * = substitutiva no lugar da prova não feita.</p>
    <div class="hist">${bins.map((b) => `<div class="${b.from < N.TH.PASS ? "lo" : ""}" style="height:${100 * b.n / mx}%" title="${b.from}–${b.to}: ${b.n} aluno(s)"><span>${b.n || ""}</span></div>`).join("")}</div>
    <div class="hlab">${bins.map((b) => `<span>${b.from}</span>`).join("")}</div>
    <div class="row"><button id="ntCsvS">Baixar CSV da secretaria</button><button class="ghost" id="ntCsvF">Baixar CSV completo</button>
      <button class="save" id="ntSaveB" ${DIRTY ? "" : "disabled"}>Salvar bônus</button>
      <span class="mini">Bônus: pontos somados à nota do semestre (antes do exame especial), de −20 a 20.</span></div>
    <div class="scroll" style="margin-top:10px;max-height:640px"><table class="nt">
      <tr><th style="text-align:left">Aluno</th><th>Turma</th><th>P1</th><th>P2</th><th>P3</th><th>Sub</th><th>Exame esp.</th>
        <th title="atividades enviadas / dias presentes com atividade">Ativ.</th><th>Faltas</th><th>Bônus</th><th>Semestre</th><th>Final</th><th>Resultado</th></tr>
      ${rows.map((x) => `<tr data-m="${esc(x.st.matricula)}"><td class="nm" title="${esc(x.st.matricula)}">${esc(x.st.nome)}</td><td>${esc(x.st.turma)}</td>
        ${cell(x.g.p1, "p1", x.r.usedSub)}${cell(x.g.p2, "p2", x.r.usedSub)}${cell(x.g.p3, "p3", x.r.usedSub)}${cell(x.g.sub, "sub")}${cell(x.g.ee, "ee")}
        <td title="${x.ativ.num}/${x.ativ.den}">${x.ativ.pct == null ? "—" : num(Math.round(x.ativ.pct * 10) / 10)}</td>
        <td class="${x.r.over ? "rR" : ""}">${x.freq.F}${x.freq.Q ? `<span class="dim" title="a verificar na aba Presença"> +${x.freq.Q}?</span>` : ""}</td>
        <td><input class="bn" type="number" step="0.5" min="-20" max="20" data-bn="${esc(x.st.matricula)}" value="${x.bonus || ""}"></td>
        ${tail(x)}</tr>`).join("")}
    </table></div>
  </div>`;
  // a bonus changes only its row (re-rendering the table would lose the focus while typing)
  C.root.querySelectorAll("input[data-bn]").forEach((i) => i.addEventListener("change", () => {
    const m = i.dataset.bn, v = Number(i.value); CFG.bonus ||= {};
    if (Number.isFinite(v) && v) CFG.bonus[m] = Math.max(-20, Math.min(20, v)); else delete CFG.bonus[m];
    DIRTY = true; recompute(); $("ntSaveB").disabled = false;
    const x = RES.rows.find((y) => y.st.matricula === m), tr = i.closest("tr");
    tr.querySelectorAll("td.tl").forEach((td) => td.remove());
    tr.insertAdjacentHTML("beforeend", tail(x));
  }));
  $("ntSaveB").addEventListener("click", async () => { if (await save("Bônus")) { const y = $("ntPane").querySelector(".scroll")?.scrollTop; renderNotas(); const sc = $("ntPane").querySelector(".scroll"); if (sc) sc.scrollTop = y || 0; } });
  const sem = C.sem().replace("/", "-");
  $("ntCsvS").addEventListener("click", () => {
    if (!(CFG.aulas > 0)) { say("ntMsg", "Preencha “Aulas no semestre” na aba Regras antes de gerar o CSV da secretaria.", "err"); return; }
    if (pend && !confirm(`${pend} aluno(s) ainda com correção incompleta. Baixar assim mesmo?`)) return;
    csv(`notas_secretaria_${sem}.csv`, [["matricula", "nome", "turma", "nota final", "faltas", "reprovado por frequencia"],
      ...rows.map((x) => [x.st.matricula, x.st.nome, x.st.turma, x.r.final, x.freq.F, x.r.over ? "SIM" : ""])]);
  });
  $("ntCsvF").addEventListener("click", () => csv(`notas_completas_${sem}.csv`,
    [["matricula", "nome", "turma", "situacao", "P1", "P2", "P3", "substitutiva", "sub no lugar de", "exame especial",
      "atividades (%)", "atividades enviadas", "dias contados", "faltas", "a verificar", `aulas (${RES.rows[0]?.freq.N ?? ""})`,
      "bonus", "nota do semestre", "nota final", "resultado"],
     ...RES.rows.map((x) => [x.st.matricula, x.st.nome, x.st.turma, x.st.status, x.g.p1 ?? "", x.g.p2 ?? "", x.g.p3 ?? "", x.g.sub ?? "",
       x.r.usedSub ? N.SLOT_LABEL[x.r.usedSub] : "", x.g.ee ?? "", x.ativ.pct == null ? "" : Math.round(x.ativ.pct * 10) / 10,
       x.ativ.num, x.ativ.den, x.freq.F, x.freq.Q, x.freq.N, x.bonus || "", x.r.semester ?? "", x.r.final ?? "", x.r.result])]));
}

// ---------------- Alterações após a publicação ----------------
function renderAlt() {
  const names = new Map((C.roster() || []).map((s) => [s.matricula, s]));
  const ch = N.changesAfterPublication(D.exams, CFG, new Map([...names].map(([m, s]) => [m, s.nome])));
  const finalOf = new Map(RES.rows.map((x) => [x.st.matricula, x.r.final]));
  const unpublished = D.exams.filter((e) => !e.published_at).map((e) => e.title);
  $("ntPane").innerHTML = `<div class="card">
    <h3>Notas alteradas depois da publicação do relatório</h3>
    <p class="sub">Reconstruído das datas já gravadas: cada evento de correção posterior à publicação do relatório daquela prova.
      Várias mudanças seguidas do mesmo aluno na mesma prova aparecem como uma só (da nota publicada à atual).</p>
    ${unpublished.length ? `<p class="mini">Sem relatório publicado (não entram): ${unpublished.map(esc).join(", ")}.</p>` : ""}
    ${ch.length ? `<div class="row"><button class="ghost" id="ntCsvA">Baixar CSV</button></div>
    <div class="scroll" style="margin-top:10px"><table class="nt">
      <tr><th style="text-align:left">Aluno</th><th>Turma</th><th>Prova</th><th>Publicado</th><th>Alterado</th><th>Antes</th><th>Depois</th><th>Nota final atual</th></tr>
      ${ch.map((c) => `<tr><td class="nm" title="${esc(c.matricula)}">${esc(c.nome || c.matricula)}</td><td>${esc(names.get(c.matricula)?.turma || "")}</td>
        <td class="l">${esc(c.exam)}</td><td>${brAt(c.published)}</td><td>${brAt(c.at)}</td><td>${c.from}</td><td><b>${c.to}</b></td>
        <td>${finalOf.get(c.matricula) ?? ""}</td></tr>`).join("")}
    </table></div>` : `<p class="mini ok">Nenhuma nota alterada depois da publicação.</p>`}
  </div>`;
  if (ch.length) $("ntCsvA").addEventListener("click", () => csv(`alteracoes_apos_publicacao_${C.sem().replace("/", "-")}.csv`,
    [["nome", "matricula", "turma", "prova", "publicado em", "alterado em", "nota antiga", "nota nova", "nota final esperada"],
     ...ch.map((c) => [c.nome, c.matricula, names.get(c.matricula)?.turma || "", c.exam, brAt(c.published), brAt(c.at), c.from, c.to, finalOf.get(c.matricula) ?? ""])]));
}

// ---------------- Arquivo ----------------
async function renderArq() {
  const runs = D.runs || [], acts = D.activities;
  $("ntPane").innerHTML = `<div class="card">
    <h3>Espaço usado</h3><div id="ntSpace" class="mini">Medindo…</div>
    <h3>Baixar tudo</h3>
    <p class="sub">Um zip por correção (imagens, itens, todos os eventos, barème, notas) e um por atividade (o mesmo do “Baixar” do painel).
      Os arquivos ficam no seu computador; nada é apagado no servidor.</p>
    <div class="row"><button id="ntAll">Baixar todos, um por um</button><span id="ntZipMsg" class="mini"></span></div>
    <table class="t">
      <tr><th>Correções</th><th></th></tr>
      ${runs.map((r) => `<tr><td>${esc(r.title)} <span class="mini">${esc(r.id)}</span></td><td style="width:90px"><button class="ghost" data-run="${esc(r.id)}">Baixar</button></td></tr>`).join("")}
      <tr><th>Atividades</th><th></th></tr>
      ${acts.map((a) => `<tr><td>${esc(a.title)} <span class="mini">${esc(a.id)} · ${a.done.length} aluno(s)</span></td><td><button class="ghost" data-quiz="${esc(a.id)}">Baixar</button></td></tr>`).join("")}
    </table>
  </div>`;
  C.root.querySelectorAll("button[data-run]").forEach((b) => b.addEventListener("click", () => zipOne("run", b.dataset.run)));
  C.root.querySelectorAll("button[data-quiz]").forEach((b) => b.addEventListener("click", () => zipOne("quiz", b.dataset.quiz)));
  $("ntAll").addEventListener("click", async () => {
    const jobs = [...runs.map((r) => ["run", r.id]), ...acts.map((a) => ["quiz", a.id])];
    for (const [i, [k, id]] of jobs.entries()) { if (!(await zipOne(k, id, `${i + 1}/${jobs.length} · `))) break; }
  });
  const r = await C.api({ action: "storageUsage" });
  if (!$("ntSpace")) return;
  if (!r.ok) { $("ntSpace").innerHTML = `<span class="err">${esc(C.errOf(r))}</span>`; return; }
  const F = r.data.folders, tot = F.reduce((s, x) => s + Number(x.bytes), 0), LIM = 1024 ** 3, DBL = 500 * 1048576;
  const top = new Map();
  for (const x of F) { const k = x.folder; const t = top.get(k) || { bytes: 0, files: 0 }; t.bytes += Number(x.bytes); t.files += Number(x.files); top.set(k, t); }
  const rowsT = [...top.entries()].sort((a, b) => b[1].bytes - a[1].bytes);
  const label = (k) => ({ correcao: "Correções (provas escaneadas)", presenca: "Listas de presença", relatorios: "Relatórios" }[k] || r.data.titles[k] || k);
  $("ntSpace").innerHTML = `
    <div>Arquivos: <b>${MB(tot)}</b> de 1 GB${tot > 0.8 * LIM ? ` <span class="err">— perto do limite do plano gratuito: baixe o arquivo do semestre e apague pastas antigas no painel do Supabase.</span>` : ""}</div>
    <div class="meter ${tot > 0.8 * LIM ? "hi" : ""}"><div style="width:${Math.min(100, 100 * tot / LIM)}%"></div></div>
    <div style="margin-top:8px">Banco de dados: <b>${MB(r.data.dbBytes)}</b> de 500 MB${r.data.dbBytes > 0.8 * DBL ? ' <span class="err">— perto do limite.</span>' : ""}</div>
    <div class="meter ${r.data.dbBytes > 0.8 * DBL ? "hi" : ""}"><div style="width:${Math.min(100, 100 * r.data.dbBytes / DBL)}%"></div></div>
    <details style="margin-top:8px"><summary>Por pasta</summary><table class="t">
      ${rowsT.map(([k, t]) => `<tr><td>${esc(label(k))} <span class="mini">${esc(k)}/</span></td><td class="num">${t.files} arquivo(s)</td><td class="num">${MB(t.bytes)}</td></tr>`).join("")}
    </table></details>`;
}
async function zipOne(kind, id, pre = "") {
  const m = (t, cls) => { const e = $("ntZipMsg"); if (e) { e.className = "mini " + (cls || ""); e.textContent = pre + t; } };
  try {
    const Z = await import("./export-zip.js");
    m(`${id}: preparando…`);
    let z;
    if (kind === "run") {
      const r = await C.api({ action: "archiveRun", runId: id });
      if (!r.ok) throw new Error(C.errOf(r));
      const e = D.exams.find((x) => x.id === id);
      z = await Z.runZip(r.data, e ? e.grades : null, (t) => m(`${id}: ${t}`));
    } else {
      const r = await C.api({ action: "getAnswers", quizId: id }, SUBMIT_URL);
      if (!r.ok) throw new Error(C.errOf(r));
      z = await Z.quizZip(id, r.data, (t) => m(`${id}: ${t}`));
    }
    Z.saveBlob(z.blob, z.name);
    m(`✓ ${z.name}` + (z.failed ? ` (${z.failed} arquivo(s) falharam)` : ""), z.failed ? "err" : "ok");
    return true;
  } catch (e) { m(`${id}: ${e.message}`, "err"); return false; }
}

function csv(name, rows) {
  const q = (v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const blob = new Blob(["﻿" + rows.map((r) => r.map(q).join(",")).join("\n")], { type: "text/csv;charset=utf-8" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: name });
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
