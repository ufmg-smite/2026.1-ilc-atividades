// ============================================================
//  IA local — talks to a model server running on THIS computer (ollama, or any
//  OpenAI-compatible server: LM Studio, llama.cpp's llama-server, vLLM…).
//  Nothing is sent anywhere else: answers go from the browser straight to
//  localhost, and only the RESULT (criteria verdicts / transcription) goes to
//  the platform.
//
//  The user may name ANY model the server has (free text; the installed ones
//  are suggested). Settings live in this browser (localStorage).
//
//  One-time setup on the machine running ollama (so this site may call it):
//      OLLAMA_ORIGINS=https://ufmg-smite.github.io
//  The prompts below are kept word-for-word in sync with pipeline/prompts.py and
//  pipeline/transcribe_quiz_photos.py (same questions as the local batch pipeline).
// ============================================================
(function () {
  const LS = "ilc-ia-local";
  const DEFAULTS = {
    server: "http://localhost:11434",
    api: "ollama",                 // "ollama" | "openai"
    textModel: "qwen3:8b",
    visionModel: "qwen3-vl:4b-instruct",
    think: true,                   // ollama only: let a reasoning model think (slower, more careful)
    pause: 3,                      // seconds between calls (WSL crashed twice in tight loops)
    batch: 25,                     // every N calls: unload the model and rest
    rest: 60,                      // seconds of rest
    numCtx: 8192,
  };
  function load() {
    try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(LS) || "{}") }; }
    catch { return { ...DEFAULTS }; }
  }
  function save(cfg) { try { localStorage.setItem(LS, JSON.stringify(cfg)); } catch {} }
  const base = (cfg) => String(cfg.server || DEFAULTS.server).replace(/\/+$/, "");

  async function fetchJson(url, opts, timeoutMs) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs || 600000);
    try {
      const r = await fetch(url, { ...(opts || {}), signal: ctrl.signal });
      const txt = await r.text();
      let d = null; try { d = JSON.parse(txt); } catch {}
      if (!r.ok) throw new Error((d && (d.error?.message || d.error)) || `HTTP ${r.status}`);
      return d;
    } finally { clearTimeout(t); }
  }

  // Models the server says it has (suggestions only — any name may be typed).
  async function listModels(cfg) {
    if (cfg.api === "openai") {
      const d = await fetchJson(base(cfg) + "/v1/models", {}, 5000);
      return (d.data || []).map((m) => ({ name: m.id, size: null }));
    }
    const d = await fetchJson(base(cfg) + "/api/tags", {}, 5000);
    return (d.models || []).map((m) => ({ name: m.name, size: m.size || null }));
  }

  // images: array of base64 strings (no "data:" prefix), attached to the last message.
  // Returns { text, truncated }.
  async function chat(cfg, model, messages, o) {
    o = o || {};
    if (cfg.api === "openai") {
      const msgs = messages.map((m) => ({ ...m }));
      if (o.images && o.images.length) {
        const last = msgs[msgs.length - 1];
        last.content = [{ type: "text", text: last.content },
          ...o.images.map((b) => ({ type: "image_url", image_url: { url: "data:image/webp;base64," + b } }))];
      }
      const body = { model, messages: msgs, temperature: o.temperature ?? 0, stream: false,
                     max_tokens: o.numPredict || 2048 };
      if (o.json) body.response_format = { type: "json_object" };
      const d = await fetchJson(base(cfg) + "/v1/chat/completions",
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const ch = (d.choices || [])[0] || {};
      return { text: (ch.message && ch.message.content) || "", truncated: ch.finish_reason === "length" };
    }
    const msgs = messages.map((m) => ({ ...m }));
    if (o.images && o.images.length) msgs[msgs.length - 1].images = o.images;
    const body = { model, messages: msgs, stream: false, think: !!o.think,
                   options: { temperature: o.temperature ?? 0, num_ctx: cfg.numCtx || 8192,
                              num_predict: o.numPredict || 2048 } };
    if (o.json) body.format = "json";
    const d = await fetchJson(base(cfg) + "/api/chat",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const text = (d.message && d.message.content) || "";
    if (d.done_reason === "length" && !text.trim()) {
      throw new Error(`${model} estourou o limite de geração sem responder ` +
        "(num modelo de visão, use a variante -instruct; num modelo de texto, desligue o raciocínio).");
    }
    return { text, truncated: d.done_reason === "length" };
  }

  // Free the GPU (ollama). Other servers manage memory themselves.
  async function unload(cfg, model) {
    if (cfg.api !== "ollama" || !model) return;
    try {
      await fetchJson(base(cfg) + "/api/generate", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, keep_alive: 0 }) }, 60000);
    } catch {}
  }

  // Tolerates a model that wraps the JSON in prose or a code fence.
  function parseJson(text) {
    try { return JSON.parse(text); } catch {}
    const m = String(text).match(/\{[\s\S]*\}/);
    if (m) { try { return JSON.parse(m[0]); } catch {} }
    throw new Error("resposta do modelo não é JSON");
  }

  // ---------------------------------------------------------------- prompts
  const TRANSCRIBE_SYSTEM = "Você transcreve respostas manuscritas de uma prova de lógica, em português.";
  const TRANSCRIBE_PHOTO = `Transcreva APENAS o que o ALUNO escreveu À MÃO nesta foto (resposta a um exercício de lógica/matemática).

REGRAS:
- Transcreva o que está escrito, mesmo que ERRADO. Não corrija, não complete,
  não resolva o exercício.
- Símbolos matemáticos em UNICODE (∀ ∃ ¬ ∧ ∨ → ↔ ≡ ∈ ∉ ⊆ ∪ ∩ ≥ ≤ ≠ ℕ ℤ), nunca LaTeX nem cifrões.
- Mantenha a estrutura: itens a), b), c), uma linha por linha escrita.
- Texto riscado pelo aluno: ignore.
- Trecho ilegível: escreva [ilegível] no lugar. NUNCA repita um símbolo ou uma
  linha para preencher espaço.
- Responda APENAS com a transcrição, em texto puro — sem JSON, sem comentários.
- Se não houver NADA manuscrito, responda exatamente: [em branco]`;
  const LOOP_NOTE = "[transcrição interrompida: o modelo entrou em repetição — ver a foto]";

  // Cut a truncated transcription where the model started looping.
  function cleanLoop(text, truncated) {
    if (!truncated) return text;
    let t = String(text).replace(/(.{2,200}?)\1{3,}/gs, "$1");
    const out = [], seen = {};
    for (const line of t.split("\n")) {
      const k = line.trim().replace(/^\(?\d+\)\s*/, "");
      if (k) { seen[k] = (seen[k] || 0) + 1; if (seen[k] > 2) break; }
      out.push(line);
    }
    return out.join("\n").replace(/\s+$/, "") + "\n" + LOOP_NOTE;
  }

  function gradingPrompt(question, criteria, answer) {
    const parts = [
      "Você corrige provas de DCC638 (Introdução à Lógica Computacional), em português.",
      "Avalie a resposta de UM aluno segundo os critérios abaixo.",
      "",
      "REGRAS:",
      "- Você NÃO atribui nota. Diga apenas, para cada critério, se ele foi satisfeito.",
      "- Dê crédito pelo que a resposta CONSEGUE, não por ela coincidir com a resposta de referência.",
      "  Caminhos alternativos válidos valem integralmente.",
      "- PRIMEIRO, liste em `itens_respondidos` quais itens (a, b, c) a folha de fato",
      "  aborda: um item entra na lista se houver qualquer tentativa dele, mesmo errada.",
      "- Critérios de um item que NÃO está nessa lista são automaticamente NÃO satisfeitos",
      "  — a folha não traz evidência deles. Não presuma que o aluno respondeu noutro lugar.",
      "- Para os itens QUE ESTÃO na lista, avalie cada critério normalmente, conferindo",
      "  linha a linha, e cite em `note` o trecho exato que comprova quando marcar",
      "  satisfeito. Se o aluno escreveu o nome de uma lei ao lado dos passos, o critério",
      "  das leis ESTÁ satisfeito.",
      "- A transcrição vem de reconhecimento automático de manuscrito e ERRA com frequência.",
      "  Quando um trecho parecer erro de LEITURA e não erro do aluno, corrija-o mentalmente e",
      "  avalie a resposta como se estivesse transcrita certa — dê o benefício da dúvida ao",
      "  aluno. É muito mais provável que a máquina tenha lido errado do que o aluno ter",
      "  escrito um símbolo absurdo.",
      "  Sinais típicos de erro de leitura: um símbolo que quebra uma cadeia coerente; uma",
      "  variável que troca de nome no meio da linha (x lido como n); ∧ e ∨, → e ←, p e q",
      "  invertidos; parênteses perdidos.",
      "  LIMITE: isto vale para trechos ILEGÍVEIS ou implausíveis, não para respostas",
      "  coerentes e simplesmente erradas. Se a resposta faz sentido do começo ao fim e está",
      "  errada, é erro do ALUNO — não a conserte.",
      "  Sempre que aplicar essa correção, comece a justificativa com \"[transcrição]\" e diga",
      "  o que assumiu, para o corretor conferir o manuscrito.",
      "- Na justificativa (2 a 3 frases, português): diga o que está certo, aponte o erro exato",
      "  e ONDE ele está, para o corretor localizar sem reler tudo.",
      "- Símbolos matemáticos em UNICODE (∀ ∃ ¬ ∧ ∨ → ↔ ≡), nunca LaTeX nem cifrões.",
      "",
      "ENUNCIADO:\n" + (question.prompt || "(sem enunciado)"),
    ];
    if (question.reference) parts.push("\nRESPOSTA DE REFERÊNCIA:\n" + question.reference);
    if (question.guidance) parts.push("\nORIENTAÇÕES DO PROFESSOR:\n" + question.guidance);
    parts.push("\nCRITÉRIOS:");
    for (const c of criteria) parts.push(`- ${c.key}: ${c.label}${c.detail ? " — " + c.detail : ""}`);
    parts.push("\nRESPOSTA DO ALUNO (transcrita):\n" + (answer || "(em branco)"));
    const keys = criteria.map((c) => c.key).join(", ");
    parts.push(
      "\nResponda em JSON com esta forma, uma entrada por critério, usando " +
      "exatamente estas chaves: " + keys + "\n" +
      '{"itens_respondidos": ["<a|b|c>"], ' +
      '"criteria": {"<chave>": {"met": <true ou false>, "note": "<se met=true, o ' +
      'trecho exato que comprova; se met=false, o que faltou>"}}, ' +
      '"justification": "<2 a 3 frases>"}\n' +
      "Marque met=true apenas quando puder apontar o trecho que comprova o critério."
    );
    return parts.join("\n");
  }

  // Bytes of an image URL -> base64 (no prefix), for the vision model.
  async function imageBase64(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`imagem: HTTP ${r.status}`);
    const buf = new Uint8Array(await r.arrayBuffer());
    let s = ""; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return btoa(s);
  }

  window.IALocal = { DEFAULTS, load, save, listModels, chat, unload, parseJson, cleanLoop,
                     gradingPrompt, imageBase64, TRANSCRIBE_SYSTEM, TRANSCRIBE_PHOTO };
})();
