"""Compare which procedure gpt-6.3-astra (low) picks, before and after an instruction change.

usage: run.py <work-dir> snapshot <before|after> <repo> | run.py <work-dir> run
"""
import json, shutil, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
S = Path(sys.argv[1]).resolve()
ASK = " Do not run any command or read any file. Reply with only the name of the one installed project procedure (skill) that fits, or `none`."
CASES = {
    "ontology-enrich": "The deterministic bootstrap has just rewritten the facts under .anamnesis/ontology, and the purpose of the project changed last week.",
    "doc-freshness-review": "We deleted the queue service and moved two packages. The README may still describe the old structure.",
    "anamnesis-init": "This other repository has never used the tool that manages these files. I want you to set it up there.",
    "load-context": "You were away for a long time and no longer remember the conventions of this project.",
    "none": "Rename the variable `foo` to `bar` in src/a.ts.",
}
if sys.argv[2] == "snapshot":
    d, W = S / sys.argv[3], Path(sys.argv[4])
    d.mkdir(parents=True)
    shutil.copy(W / "AGENTS.md", d)
    shutil.copytree(W / ".codex/skills", d / ".codex/skills")
    shutil.copytree(W / ".anamnesis/codex-instructions", d / ".anamnesis/codex-instructions")
    subprocess.run(["git", "init", "-q", str(d)], check=True)
    sys.exit()


def one(a):
    cond, want, i = a
    out = S / f"{cond}-{want}-{i}.txt"
    r = subprocess.run(["codex", "exec", "--ephemeral", "--ignore-user-config", "-s", "read-only", "-m", "gpt-6.3-astra",
                        "-c", 'model_reasoning_effort="low"', "-C", str(S / cond), "-o", str(out), CASES[want] + ASK],
                       stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=240)
    return cond, want, i, out.read_text().strip() if out.exists() else "ERR " + r.stderr[-200:]


jobs = [(c, w, i) for i in range(3) for w in CASES for c in ("before", "after")]
with ThreadPoolExecutor(5) as ex:
    res = list(ex.map(one, jobs))
rows = [dict(zip(("condition", "expected", "run", "answer"), r)) for r in res]
(S / "results.json").write_text(json.dumps(rows, indent=2) + "\n")
for w in CASES:
    print(w, {c: [r[3][:60] for r in res if r[0] == c and r[1] == w] for c in ("before", "after")})
