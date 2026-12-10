// ============================================================
//  Zip exports shared by admin.html ("Baixar" of an activity) and preparo.html
//  (tab "Notas e arquivo", end-of-semester archive). Needs lib/jszip.min.js (global JSZip).
//    quizZip: the answers of one activity (getAnswers of the `submit` function).
//    runZip:  everything of one correction (archiveRun of the `preparo` function):
//             page images, items, every event, barème, questions, final grades.
// ============================================================

export const csvCell = (v) => {
  const s = String(v == null ? "" : v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const csvOf = (rows) => rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
export const sanName = (s) =>
  (String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")) || "aluno";
const qKey = (qid) => {
  const m = String(qid).match(/(\d+)$/);
  return [String(qid).replace(/\d+$/, ""), m ? parseInt(m[1], 10) : 0, String(qid)];
};
export const qCmp = (a, b) => {
  const ka = qKey(a), kb = qKey(b);
  if (ka[0] !== kb[0]) return ka[0] < kb[0] ? -1 : 1;
  if (ka[1] !== kb[1]) return ka[1] - kb[1];
  return a < b ? -1 : a > b ? 1 : 0;
};
const extOf = (u) => { const m = String(u || "").split("?")[0].match(/\.([a-z0-9]+)$/i); return m ? m[1].toLowerCase() : "webp"; };

function needZip() {
  if (typeof JSZip === "undefined") throw new Error("Biblioteca de compactação não carregou.");
  return new JSZip();
}
async function fetchAll(zip, jobs, progress) {
  let done = 0, failed = 0;
  const next = async () => {
    while (jobs.length) {
      const job = jobs.shift();
      try {
        const resp = await fetch(job.url);
        if (!resp.ok) throw new Error("http " + resp.status);
        zip.file(job.name, await resp.blob());
      } catch { failed++; }
      done++; progress?.(`Baixando arquivos… ${done}/${done + jobs.length}`);
    }
  };
  await Promise.all([next(), next(), next(), next()]);
  return failed;
}
export function saveBlob(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// data = getAnswers result {submissions, images}. Returns {blob, name, students, photos, failed}.
export async function quizZip(id, data, progress) {
  const zip = needZip();
  const subs = data.submissions || [];
  const id2url = {}; for (const im of (data.images || [])) id2url[im.id] = im.url;
  // latest per (email, question); students email->name (subs are oldest->newest, last wins)
  const latest = {}, students = {};
  for (const r of subs) {
    const email = String(r.student_email || "").trim().toLowerCase();
    students[email] = String(r.student_name || "").trim() || students[email] || "";
    latest[email + "||" + r.question_id] = r;
  }
  const questions = [...new Set(subs.map((r) => r.question_id))].sort(qCmp);
  const nameLc = (e) => (students[e] || "").toLowerCase();
  const emails = Object.keys(students).sort((a, b) =>
    nameLc(a) < nameLc(b) ? -1 : nameLc(a) > nameLc(b) ? 1 : (a < b ? -1 : a > b ? 1 : 0));
  // respostas.csv (one row per student)
  const resp = [["student_name", "student_email", ...questions, "answered"]];
  for (const email of emails) {
    const cells = questions.map((q) => (latest[email + "||" + q] || {}).answer || "");
    resp.push([students[email], email, ...cells, cells.filter((c) => String(c).trim()).length]);
  }
  // tempos.csv (every submission)
  const tempos = [["student_name", "student_email", "question_id", "created_at_utc"],
    ...subs.map((r) => [r.student_name || "", r.student_email || "", r.question_id, r.created_at || ""])];
  // para_analise.md + list of photos to fetch
  let md = `# ${id} — respostas\n`;
  const folder = `${id}_export`, jobs = [];
  for (const q of questions) {
    md += `\n## ${q}\n`;
    for (const email of emails) {
      const r = latest[email + "||" + q]; if (!r) continue;
      const name = students[email];
      md += `\n**${name}**\n${String(r.answer || "").trim() || "(sem texto)"}\n`;
      const ids = r.image_ids || [], files = [];
      for (let k = 0; k < ids.length; k++) {
        const url = id2url[ids[k]]; if (!url) continue;
        const fname = `${q}__${sanName(name)}__${k + 1}.${extOf(url)}`;
        jobs.push({ url, name: `${folder}/${fname}` }); files.push(fname);
      }
      if (files.length) md += "Fotos: " + files.map((x) => "`" + x + "`").join(", ") + "\n";
    }
  }
  zip.file(`${folder}/respostas.csv`, csvOf(resp));
  zip.file(`${folder}/tempos.csv`, csvOf(tempos));
  zip.file(`${folder}/para_analise.md`, md);
  const photos = jobs.length, failed = await fetchAll(zip, jobs, progress);
  progress?.("Compactando…");
  return { blob: await zip.generateAsync({ type: "blob" }), name: `${folder}.zip`, students: emails.length, photos, failed };
}

// data = archiveRun result; grades = {matrícula: nota} (optional, from the Notas tab).
export async function runZip(data, grades, progress) {
  const zip = needZip();
  const id = data.run.id, folder = `${id}_arquivo`;
  const linkOf = new Map((data.links || []).map((l) => [l.student_key, l.matricula]));
  const jobs = [], seen = new Set();
  const itemRows = [["item_id", "questao", "student_key", "matricula", "nome", "email", "arquivos", "resposta_digitada", "transcricao"]];
  for (const it of data.items) {
    const files = [];
    (it.image_paths || []).forEach((p, k) => {
      const url = data.urls[p]; if (!url) return;
      const fname = `imagens/${sanName(it.student_name || it.student_key)}__${it.question_id}__${k + 1}.${extOf(p)}`;
      if (!seen.has(p)) { seen.add(p); jobs.push({ url, name: `${folder}/${fname}` }); }
      files.push(fname);
    });
    itemRows.push([it.id, it.question_id, it.student_key, linkOf.get(it.student_key) || "", it.student_name || "",
      it.student_email || "", files.join(" "), it.typed_answer || "", it.transcription || ""]);
  }
  const evRows = [["item_id", "tipo", "pontos", "justificativa", "criterios", "por", "papel", "quando_utc"],
    ...data.events.map((e) => [e.item_id, e.kind, e.score ?? "", e.justification || "",
      e.criteria ? JSON.stringify(e.criteria) : "", e.actor_email || "", e.actor_role || "", e.created_at])];
  const critRows = [["questao", "chave", "rotulo", "detalhe", "pontos", "posicao", "ativo"],
    ...data.criteria.map((c) => [c.question_id, c.key, c.label, c.detail || "", c.points, c.position, c.active])];
  zip.file(`${folder}/itens.csv`, csvOf(itemRows));
  zip.file(`${folder}/eventos.csv`, csvOf(evRows));
  zip.file(`${folder}/bareme.csv`, csvOf(critRows));
  zip.file(`${folder}/questoes.json`, JSON.stringify(data.questions, null, 1));
  if ((data.versions || []).length) {
    zip.file(`${folder}/paginas_substituidas.csv`, csvOf([["item_id", "pagina", "antiga", "nova", "por", "restauracao", "quando_utc"],
      ...data.versions.map((v) => [v.item_id, v.idx, v.old_path, v.new_path, v.by_email, v.restore, v.at])]));
  }
  if (grades) {
    zip.file(`${folder}/notas.csv`, csvOf([["matricula", "nota"], ...Object.entries(grades).sort()]));
  }
  const files = jobs.length, failed = await fetchAll(zip, jobs, progress);
  progress?.("Compactando…");
  return { blob: await zip.generateAsync({ type: "blob" }), name: `${folder}.zip`, items: data.items.length, files, failed };
}
