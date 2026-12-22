"""Summarize Work A/B results: paired log ratios (enabled / disabled) and a stratified bootstrap."""
import json
import math
import random
import sys


def cost(side):
    return sum(r["usage"]["cost_usd"] for r in side["agent_runs"])


def pct(logs):
    return (math.exp(sum(logs) / len(logs)) - 1) * 100


def pooled(groups, draws=10000):
    every = [x for g in groups for x in g]
    rng = random.Random(20261222)
    boots = sorted(
        pct([rng.choice(g) for g in groups for _ in g]) for _ in range(draws)
    )
    return f"{pct(every):+.1f}% [{boots[int(draws * .025)]:+.1f}, {boots[int(draws * .975)]:+.1f}]"


for file in sys.argv[1:]:
    data = json.load(open(file))
    runs = data["runs"]
    print(f"\n{data['model']} pairs={len(runs)} planned={data['planned_invocations']} actual={data['actual_invocations']}")
    tok, usd = {}, {}
    for r in runs:
        d, e = r["disabled"], r["enabled"]
        tok.setdefault(r["scenario"], []).append(math.log(e["tokens"]["total_tokens"] / d["tokens"]["total_tokens"]))
        usd.setdefault(r["scenario"], []).append(math.log(cost(e) / cost(d)))
    print("tokens", pooled(list(tok.values())))
    print("cost  ", pooled(list(usd.values())))
    for s, v in tok.items():
        print(f"  {s}: {pct(v):+.1f}% ({sum(x < 0 for x in v)}/{len(v)}) cost {pct(usd[s]):+.1f}%")
    for name in ("disabled", "enabled"):
        sides = [r[name] for r in runs]
        n = len(sides)
        calls = [a for s in sides for a in s["agent_runs"]]
        print(name, {
            "exec_ok": sum(s["execution_ok"] for s in sides),
            "completion": sum(s["completion_correct"] for s in sides),
            "gate": sum(s["gate_correct"] for s in sides),
            "req_recall": round(sum(s["requirement_recall_pct"] for s in sides) / n, 1),
            "status_recall": round(sum(s["status_recall_pct"] for s in sides) / n, 1),
            "hallucinated": sum(s["hallucinated_requirements"] for s in sides),
            "calls": len(calls),
            "turns_max": max(a["num_turns"] for a in calls),
            "tokens": sum(s["tokens"]["total_tokens"] for s in sides),
            "cost": round(sum(cost(s) for s in sides), 3),
            "models": sorted({m for a in calls for m in a["models"]}),
        })
