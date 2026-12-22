"""Lead vs subagent tokens and how subagents start (fork or fresh). Read-only; prints aggregates only.
Usage: measure_subagents.py SINCE [UNTIL]   (UTC ISO times; UNTIL is exclusive)"""
import json
import statistics as st
import sys
from collections import Counter, defaultdict
from pathlib import Path

SINCE = sys.argv[1]
UNTIL = sys.argv[2] if len(sys.argv) > 2 else "9999"
HOME = Path.home()
roots = [HOME / ".claude/projects", *(HOME / "Library/Application Support/orca/claude-profiles").glob("*/home/projects")]
files = {p.resolve() for r in roots for p in r.glob("**/*.jsonl")}
KEYS = ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens")
total = defaultdict(Counter)
first = defaultdict(list)
models = Counter()
types = Counter()
layout = Counter()
seen = set()


def meta_type(path):
    m = path.with_suffix(".meta.json")
    try:
        return json.loads(m.read_text()).get("agentType") or "unknown"
    except (OSError, ValueError):
        return "no-meta"


for path in files:
    is_sub = "subagents" in path.parts
    kind = "sub:" + meta_type(path) if is_sub else "lead"
    got_first = False
    used = False
    with path.open(encoding="utf-8", errors="replace") as fh:
        for line in fh:
            if '"assistant"' not in line:
                continue
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if r.get("type") != "assistant" or not SINCE <= (r.get("timestamp") or "") < UNTIL:
                continue
            m = r["message"]
            if str(m.get("model", "<")).startswith("<"):
                continue
            for b in m.get("content") or []:
                if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("name") in ("Agent", "Task"):
                    if b["id"] not in seen:
                        seen.add(b["id"])
                        types[(b.get("input") or {}).get("subagent_type") or "(default)"] += 1
            if m.get("id") in seen:
                continue
            seen.add(m.get("id"))
            u = m.get("usage") or {}
            c = total[kind]
            for k in KEYS:
                c[k] += u.get(k) or 0
            c["calls"] += 1
            models[m["model"]] += sum(u.get(k) or 0 for k in KEYS)
            used = True
            if not got_first:
                got_first = True
                first[kind].append(sum(u.get(k) or 0 for k in KEYS[:3]))
    layout[kind.split(":")[0] if used else "unused"] += 1

print("files", dict(layout))
print("agent launches by type", types.most_common(15))
grand = sum(sum(c[k] for k in KEYS) for c in total.values()) or 1
print("token share by model", [(k, f"{v/grand:.1%}") for k, v in models.most_common(10)])
for kind, c in sorted(total.items(), key=lambda x: -sum(x[1][k] for k in KEYS)):
    s = sum(c[k] for k in KEYS)
    inp = s - c["output_tokens"]
    f = first[kind]
    print(f"{kind}: n={len(f)} calls={c['calls']} total={s/1e6:.1f}M share={s/grand:.1%} avg_in={inp/c['calls']/1e3:.0f}K "
          f"cache_write={c['cache_creation_input_tokens']/1e6:.1f}M first_in median={st.median(f)/1e3:.0f}K max={max(f)/1e3:.0f}K")
