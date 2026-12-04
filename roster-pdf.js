// ============================================================
//  Reads an official UFMG "Lista para Assinaturas" PDF (text layer) with pdf.js,
//  in the browser — the file never leaves the computer; only the rows do.
//
//  Layout (one row per student, ~15 pt apart):
//      Nº   Matrícula    Nome                          Assinatura
//      1    2026xxxxxx   NOME DO ALUNO
//  A student who left has the name ABOVE the matrícula baseline and a status
//  note BELOW it: "CANC. A PEDIDO" / "CANC. AUTOMATICO" (-> cancelado) or
//  "TRANCAMENTO TOTAL" / "TRANC SEM JUSTIFIC" (-> trancado). The old
//  pipeline/attendance.py roster() missed the trancamentos.
//  Header: "Período: 2026/2", "Turma: TA1", "Emissão 15/09/2026".
// ============================================================

const MATR = /^\d{10}$/;
const DATE = /^\d{2}\/\d{2}\/\d{4}$/;
const STATUS = /^(CANC|TRANC)/i;   // "CANC. A PEDIDO", "CANC. AUTOMATICO", "TRANCAMENTO TOTAL", "TRANC SEM JUSTIFIC"
const ROW_TOL = 7;   // a name / CANC belongs to the matrícula within ±7 pt (rows are ~15 pt apart)

// Value printed right of a label on the same baseline ("Turma:" -> "TA1").
function valueRightOf(items, label) {
  const l = items.find((it) => it.s === label);
  if (!l) return null;
  const v = items.filter((it) => Math.abs(it.y - l.y) < 2 && it.x > l.x)
                 .sort((a, b) => a.x - b.x)[0];
  return v ? v.s : null;
}

// pdfjs: the pdf.js module; data: ArrayBuffer/Uint8Array.
// -> { periodo, turma, emissao, rows: [{matricula, nome, turma, status, obs}], warnings: [] }
export async function parseRosterPdf(pdfjs, data) {
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
  let periodo = null, turma = null, emissao = null;
  const rows = [], warnings = [];
  for (let pn = 1; pn <= doc.numPages; pn++) {
    const page = await doc.getPage(pn);
    const tc = await page.getTextContent();
    const items = tc.items
      .filter((it) => it.str && it.str.trim())
      .map((it) => ({ s: it.str.replace(/\s+/g, " ").trim(), x: it.transform[4], y: it.transform[5] }));

    const per = valueRightOf(items, "Período:");
    const tur = valueRightOf(items, "Turma:");
    if (per) {
      if (periodo && per !== periodo) warnings.push(`página ${pn}: período ${per} ≠ ${periodo}`);
      periodo = periodo || per;
    }
    if (tur) {
      if (turma && tur !== turma) warnings.push(`página ${pn}: turma ${tur} ≠ ${turma}`);
      turma = turma || tur;
    }
    if (!emissao) { const d = items.find((it) => DATE.test(it.s)); if (d) emissao = d.s; }

    const sig = items.find((it) => it.s === "Assinatura");
    const sigX = sig ? sig.x : Infinity;
    for (const m of items.filter((it) => MATR.test(it.s))) {
      // Name column: right of the matrícula, left of "Assinatura", close vertically.
      const near = items.filter((it) => it !== m && it.x > m.x + 20 && it.x < sigX - 5 &&
                                        Math.abs(it.y - m.y) <= ROW_TOL);
      const notes = near.filter((it) => STATUS.test(it.s));
      const names = near.filter((it) => !STATUS.test(it.s) && /[A-Za-zÀ-ÿ]/.test(it.s));
      if (!names.length) { warnings.push(`página ${pn}: matrícula ${m.s} sem nome`); continue; }
      // The name sits on the matrícula baseline, or just above it when a status note is
      // printed below. Anything else in the name column is shown as a warning (a wrapped
      // long name, or a status note this parser does not know).
      const top = Math.max(...names.map((it) => it.y));
      const main = names.filter((it) => top - it.y < 1.5).sort((a, b) => a.x - b.x);
      const extra = names.filter((it) => top - it.y >= 1.5).sort((a, b) => (b.y - a.y) || (a.x - b.x));
      let nome = main.map((it) => it.s).join(" ").trim();
      if (extra.length) {
        nome += " " + extra.map((it) => it.s).join(" ");
        warnings.push(`página ${pn}: matrícula ${m.s}: nome em duas linhas — conferir`);
      }
      const obs = notes.map((it) => it.s).join(" ");
      const status = /^CANC/i.test(obs) ? "cancelado" : /^TRANC/i.test(obs) ? "trancado" : "ativo";
      rows.push({ matricula: m.s, nome, turma: (turma || "").toUpperCase(), status, obs });
    }
  }
  // The turma may only be read on page 1: fill it in everywhere.
  for (const r of rows) if (!r.turma) r.turma = (turma || "").toUpperCase();
  if (!rows.length) warnings.push("nenhuma matrícula encontrada (o PDF tem camada de texto?)");
  return { periodo, turma: turma ? turma.toUpperCase() : null, emissao, rows, warnings };
}
