#!/usr/bin/env python3
"""Fill the "Minhas correções" tables (supabase/student_reports.sql).

Subcommands (run supabase/student_reports.sql first):

  access      hash the PRIVATE local codes (dados/relatorios/acesso/codigos_relatorio.csv,
              generated offline with `secrets`) into student_access — salted
              PBKDF2-SHA256, 100000 iterations; the code itself is never sent or printed.
              Must match the check in supabase/functions/relatorios/index.ts.
  run         report_runs + report_questions for one correction run: title, nota_base,
              question number per version (from the booklet page order), titles, and the
              gabaritos in dados/relatorios/gabaritos/<run>.json (+ uploads their assets).
              Never touches `published` once the run exists.
  link        report_students: matrícula -> graded booklet (correction_items.student_key),
              from the human-verified name mapping (dados/attendence_list/notas_prova1.csv).
  test        two staff test accounts (preview: they see unpublished runs), linked to two
              real booklets; their codes are written to dados/relatorios/acesso/teste.csv.
  publish     set report_runs.published (--off to hide again). Staff can also do it from
              correcao.html ("Relatório"), which links students through student_emails.
  feedback    report_questions.feedback (skills -> homework exercises, the report's skills table)
              and titles, from dados/relatorios/quizzes/<run>/feedback.json, plus the gabaritos from
              dados/relatorios/gabaritos/<run>.json when it exists (else they are left untouched).
  emails      student_emails (supabase/report_publish.sql): quiz e-mail -> matrícula, from the
              roster e-mails (codigos_relatorio.csv) and every quizzes/*/matricula_map.json.
  acessos     who opened their correction and when (report_access); --faltam lists who has not.

    /home/dap/miniconda3/bin/python3 setup_reports.py access
    /home/dap/miniconda3/bin/python3 setup_reports.py run --run dcc638-prova1 --title "Prova 1" --base 25

  Prova 2 (after supabase/report_rounding.sql): grade = ceil(points / 12 * 100), capped at 100
    ... run      --run dcc638-prova2 --title "Prova 2" --base 12 --rounding ceil
    ... feedback --run dcc638-prova2      (titles, booklet numbers, skills -> homework)
    ... link     --run dcc638-prova2      (from dados/exams/exam_2/mapeamento_prova2.csv)

  Prova 3 / substitutiva (no skills table: feedback.json only carries titles "[1(b)] …" and the bonus flag)
    ... run --run dcc638-prova3 --title "Prova 3" --base 16 --rounding ceil       (+ feedback, link)
    ... run --run dcc638-prova-sub --title "Prova substitutiva" --base 18 --rounding ceil
"""
import argparse, csv, hashlib, json, os, re, secrets
from collections import Counter, defaultdict
import supa

HERE = os.path.dirname(os.path.abspath(__file__))
DADOS = os.path.join(os.path.dirname(HERE), "dados")
ACCESS_CSV = os.path.join(DADOS, "relatorios", "acesso", "codigos_relatorio.csv")
TEST_CSV = os.path.join(DADOS, "relatorios", "acesso", "teste.csv")
ITER = 100000
ALPH = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
TYPE_TITLE = {"contra_modelo": "Contra-modelo", "consistencia": "Consistência de especificação",
              "formalizacao": "Formalização e equivalência", "resolucao": "Resolução (dedução natural)"}
# graded under a cancelled matrícula; the active one (with the e-mail) is used
# (old matrícula -> active one). Personal data: kept in the private, untracked dados/ folder.
_FIX = os.path.join(DADOS, "pipeline", "matricula_fix.json")
MATRICULA_FIX = json.load(open(_FIX)) if os.path.exists(_FIX) else {}

def norm_code(c):
    return re.sub(r"[^A-Z0-9]", "", c.upper())

def access_row(matricula, nome, code, preview=False):
    salt = secrets.token_hex(16)
    h = hashlib.pbkdf2_hmac("sha256", norm_code(code).encode(), bytes.fromhex(salt), ITER).hex()
    return dict(matricula=re.sub(r"\D", "", matricula), nome=nome.strip(), code_salt=salt,
                code_hash=h, iterations=ITER, active=True, preview=preview)

def upsert(table, rows, key):
    for i in range(0, len(rows), 200):
        supa.post(f"{table}?on_conflict={key}", rows[i:i + 200], prefer="resolution=merge-duplicates,return=minimal")

def cmd_access(a):
    rows = [access_row(r["matricula"], r["nome"], r["codigo_relatorio"]) for r in csv.DictReader(open(ACCESS_CSV, encoding="utf-8"))]
    upsert("student_access", rows, "matricula")
    print(f"student_access: {len(rows)} students upserted (codes not shown)")

def booklet_order(run):
    """question_id -> number in its version's booklet, by majority of page order."""
    cl = json.load(open(os.path.join(DADOS, "pipeline", "exam_transcriptions", "clusters.json"), encoding="utf-8"))
    by_student = defaultdict(list)
    for r in cl:
        by_student[(r["versao"], r["slug"])].append((min(r["pages"]), r["question"]))
    votes = defaultdict(Counter)
    for (v, _), qs in by_student.items():
        for n, (_, q) in enumerate(sorted(qs), 1):
            votes[f"v{v}_{q}"][n] += 1
    return {qid: c.most_common(1)[0][0] for qid, c in votes.items()}

def cmd_run(a):
    existing = supa.get(f"report_runs?run_id=eq.{a.run}&select=run_id")
    if not existing:
        row = dict(run_id=a.run, title=a.title, nota_base=a.base, published=False)
        if a.rounding: row["grade_rounding"] = a.rounding        # needs supabase/report_rounding.sql
        supa.post("report_runs", [row])
    else:
        upd = dict(title=a.title, nota_base=a.base)
        if a.rounding: upd["grade_rounding"] = a.rounding
        supa.patch(f"report_runs?run_id=eq.{a.run}", upd)
    qids = [q["question_id"] for q in supa.get(f"correction_questions?run_id=eq.{a.run}&select=question_id")]
    order = booklet_order(a.run)
    gpath = os.path.join(DADOS, "relatorios", "gabaritos", f"{a.run}.json")
    gab = json.load(open(gpath, encoding="utf-8")) if os.path.exists(gpath) else {}
    gab = {k: v for k, v in gab.items() if not k.startswith("_")}   # "_note" etc. are comments
    rows = []
    for qid in qids:
        if "_" not in qid:      # not a Prova 1 "v<versão>_<tipo>" id: titles/numbers come from `feedback`
            continue
        t = qid.split("_", 1)[1]
        rows.append(dict(run_id=a.run, question_id=qid, numero=order.get(qid, 0),
                         titulo=TYPE_TITLE.get(t, t), gabarito_html=gab.get(qid) or None))
    upsert("report_questions", rows, "run_id,question_id")
    # assets referenced by the gabaritos (looked up next to the gabarito file)
    for path in sorted({m for g in gab.values() if isinstance(g, str) for m in re.findall(r"\{\{asset:([^}]+)\}\}", g)}):
        local = os.path.join(DADOS, "relatorios", "gabaritos", "assets", os.path.basename(path))
        supa.upload(local, path, "image/svg+xml" if path.endswith(".svg") else "image/png")
        print("asset uploaded:", path)
    print(f"report_runs: {a.run} ({'existing, published flag untouched' if existing else 'created, NOT published'})")
    print("report_questions:", sorted((r["question_id"], r["numero"], bool(r["gabarito_html"])) for r in rows))

# human-verified booklet -> student mapping per exam (nome = roster name, matricula)
LINK_MAP = {"dcc638-prova2": os.path.join(DADOS, "exams", "exam_2", "mapeamento_prova2.csv"),
            "dcc638-prova3": os.path.join(DADOS, "exams", "exam_3", "mapeamento_prova3.csv"),
            "dcc638-prova-sub": os.path.join(DADOS, "exams", "exam_substitute", "mapeamento_prova_sub.csv")}

def slugify(s):
    import unicodedata
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", "-", s).strip("-")

def cmd_link(a):
    items = supa.get(f"correction_items?run_id=eq.{a.run}&select=student_key,student_name&limit=5000")
    if a.run in LINK_MAP:
        # booklets were keyed by slug of the roster name (or of the name read on the cover)
        mp, m = list(csv.DictReader(open(LINK_MAP[a.run], encoding="utf-8"))), {}
        for col in ("nome", "nome_lido"):                       # roster names win over cover reads
            for r in mp:
                if r.get(col): m.setdefault(slugify(r[col]), MATRICULA_FIX.get(r["matricula"], r["matricula"]))
        names = {it["student_name"]: it["student_key"] for it in items}
        by_name = {nm: m[k] for nm, k in names.items() if k in m}
    else:
        by_name = {r["nome"]: MATRICULA_FIX.get(r["matricula"], r["matricula"])
                   for r in csv.DictReader(open(os.path.join(DADOS, "attendence_list", "notas_prova1.csv"), encoding="utf-8"))}
    keys = {}
    for it in items:
        keys.setdefault(it["student_name"], set()).add(it["student_key"])
    rows, problems = [], []
    for name, ks in keys.items():
        if len(ks) != 1 or name not in by_name:
            problems.append((name, sorted(ks)))
            continue
        rows.append(dict(run_id=a.run, matricula=by_name[name], student_key=next(iter(ks))))
    if problems:
        raise SystemExit(f"not linked (fix first): {problems}")
    if len({r['matricula'] for r in rows}) != len(rows):
        raise SystemExit("two booklets map to the same matrícula — aborting")
    upsert("report_students", rows, "run_id,matricula")
    no_code = {r["matricula"] for r in rows} - {r["matricula"] for r in csv.DictReader(open(ACCESS_CSV, encoding="utf-8"))}
    print(f"report_students: {len(rows)} booklets linked; without an access code: {sorted(no_code) or 'none'}")

def cmd_test(a):
    tests = [("0000000001", "TESTE MEDIA", "henrique-ventura-vieira-prado"),
             ("0000000002", "TESTE NOTA BAIXA", "gabriel-alves-silva")]
    out = []
    for mat, nome, key in tests:
        code = "".join(secrets.choice(ALPH) for _ in range(10)); code = code[:5] + "-" + code[5:]
        upsert("student_access", [access_row(mat, nome, code, preview=True)], "matricula")
        upsert("report_students", [dict(run_id=a.run, matricula=mat, student_key=key)], "run_id,matricula")
        out.append(dict(matricula=mat, nome=nome, booklet=key, codigo=code))
    os.makedirs(os.path.dirname(TEST_CSV), exist_ok=True)
    with open(TEST_CSV, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(out[0])); w.writeheader(); w.writerows(out)
    os.chmod(TEST_CSV, 0o600)
    for o in out:
        print(f"test account {o['matricula']} -> {o['booklet']}  code {o['codigo']}")

def cmd_acessos(a):
    """Who opened their correction (report_access): first/last access and count per
    student, plus who has not opened it yet. Writes dados/relatorios/acesso/acessos.csv."""
    from datetime import datetime, timezone, timedelta
    br = timezone(timedelta(hours=-3))
    fmt = lambda iso: datetime.fromisoformat(iso).astimezone(br).strftime("%d/%m %H:%M")
    rows, off = [], 0
    while True:
        r = supa.get(f"report_access?select=matricula,at&order=at.asc&limit=1000&offset={off}")
        rows += r
        if len(r) < 1000:
            break
        off += 1000
    seen = defaultdict(list)
    for r in rows:
        seen[r["matricula"]].append(r["at"])
    linked = {l["matricula"] for l in supa.get(f"report_students?run_id=eq.{a.run}&select=matricula&limit=5000")}
    people = [r for r in csv.DictReader(open(ACCESS_CSV, encoding="utf-8")) if r["matricula"] in linked]
    out = []
    for p in sorted(people, key=lambda r: r["nome"]):
        t = seen.get(p["matricula"], [])
        out.append(dict(nome=p["nome"], matricula=p["matricula"], turma=p["turma"], email=p["email"],
                        acessos=len(t), primeiro=fmt(t[0]) if t else "", ultimo=fmt(t[-1]) if t else ""))
    path = os.path.join(DADOS, "relatorios", "acesso", "acessos.csv")
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(out[0])); w.writeheader(); w.writerows(out)
    os.chmod(path, 0o600)
    opened = [o for o in out if o["acessos"]]
    print(f"{len(opened)}/{len(out)} students with a graded exam opened their correction ({len(rows)} accesses in total)")
    print(f"details: {path}")
    if a.faltam:
        for o in out:
            if not o["acessos"]:
                print(f"  not yet: {o['nome']} ({o['matricula']}, {o['turma']}) {o['email']}")

def cmd_emails(a):
    import glob
    m = {}
    for r in csv.DictReader(open(ACCESS_CSV, encoding="utf-8")):
        if r.get("email"):
            m[r["email"].strip().lower()] = re.sub(r"\D", "", r["matricula"])
    # matricula_map.json per quiz (checked by hand) + acesso/emails_por_nome.json (quiz e-mails whose
    # student name matches exactly one roster name, accents/case ignored)
    for f in sorted(glob.glob(os.path.join(DADOS, "relatorios", "quizzes", "*", "matricula_map.json"))) + \
             [os.path.join(DADOS, "relatorios", "acesso", "emails_por_nome.json")]:
        if not os.path.exists(f):
            continue
        for e, mat in json.load(open(f, encoding="utf-8")).items():
            m[e.strip().lower()] = re.sub(r"\D", "", mat)
    known = {r["matricula"] for r in supa.get("student_access?select=matricula&limit=5000")}
    rows = [dict(email=e, matricula=mat) for e, mat in sorted(m.items()) if mat in known]
    upsert("student_emails", rows, "email")
    print(f"student_emails: {len(rows)} e-mails upserted ({len(m) - len(rows)} skipped: matrícula without access code)")

def cmd_feedback(a):
    fb = json.load(open(os.path.join(DADOS, "relatorios", "quizzes", a.run, "feedback.json"), encoding="utf-8"))
    pos = {q["question_id"]: q["position"] for q in
           supa.get(f"correction_questions?run_id=eq.{a.run}&select=question_id,position")}
    rows = []
    for qid, q in fb["questions"].items():
        f = {"skills": q["skills"]}
        if q.get("alem"):
            f["alem"] = q["alem"]
        if q.get("bonus"):                      # extra-credit question (Prova 2: Q5)
            f["bonus"] = True
        # exams: "numero" in feedback.json = the number in the booklet (versions share it)
        rows.append(dict(run_id=a.run, question_id=qid, numero=q.get("numero", pos[qid] + 1), titulo=q["titulo"], feedback=f))
    # gabaritos (Markdown + LaTeX) when dados/relatorios/gabaritos/<run>.json exists
    gpath = os.path.join(DADOS, "relatorios", "gabaritos", f"{a.run}.json")
    gab = json.load(open(gpath, encoding="utf-8")) if os.path.exists(gpath) else {}
    for r in rows:
        if gab.get(r["question_id"]):
            r["gabarito_html"] = gab[r["question_id"]]
    if gab and not all("gabarito_html" in r for r in rows):
        raise SystemExit(f"{gpath}: no gabarito for {[r['question_id'] for r in rows if 'gabarito_html' not in r]}")
    upsert("report_questions", rows, "run_id,question_id")
    print(f"report_questions: {a.run} {len(rows)} questions (skills + titles"
          f"{' + gabaritos' if gab else '; gabaritos untouched'})")

def cmd_publish(a):
    supa.patch(f"report_runs?run_id=eq.{a.run}", dict(published=not a.off))
    print(f"{a.run}: published = {not a.off}")

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("access")
    sub.add_parser("emails")
    for name in ("run", "link", "test", "publish", "acessos", "feedback"):
        s = sub.add_parser(name)
        s.add_argument("--run", default="dcc638-prova1")
        if name == "run":
            s.add_argument("--title", default="Prova 1")
            s.add_argument("--base", type=float, default=25)
            s.add_argument("--rounding", choices=["round", "ceil"], default=None,
                           help="report_runs.grade_rounding (Prova 2: ceil, to match the official sheet)")
        if name == "publish":
            s.add_argument("--off", action="store_true")
        if name == "acessos":
            s.add_argument("--faltam", action="store_true", help="also list who has not opened it yet")
    a = ap.parse_args()
    {"access": cmd_access, "emails": cmd_emails, "feedback": cmd_feedback, "run": cmd_run, "link": cmd_link, "test": cmd_test, "publish": cmd_publish,
     "acessos": cmd_acessos}[a.cmd](a)
