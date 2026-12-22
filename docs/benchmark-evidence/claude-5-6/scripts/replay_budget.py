"""Apply the 1.29.0 overBudget rule to past Claude checkpoints. Read-only; prints counts only."""
import json
from collections import Counter, deque
from datetime import datetime
from pathlib import Path

HOME = Path.home()
roots = [HOME / ".claude/projects", *(HOME / "Library/Application Support/orca/claude-profiles").glob("*/home/projects")]
files = {p.resolve() for root in roots for p in root.glob("*/*.jsonl")}
out = Counter()
for path in files:
    recent, latest, seen = deque(), 0, set()
    with path.open(encoding="utf-8", errors="replace") as fh:
        for line in fh:
            try:
                r = json.loads(line)
            except ValueError:
                continue
            ts = r.get("timestamp") or ""
            if ts < "2026-12-08" or r.get("isSidechain"):
                continue
            now = datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
            if r.get("type") == "assistant":
                m = r["message"]
                if m.get("id") in seen or str(m.get("model", "<")).startswith("<"):
                    continue
                seen.add(m.get("id"))
                u = m.get("usage") or {}
                latest = sum(u.get(k) or 0 for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
                recent.append((now, latest))
                continue
            a = r.get("attachment")
            if isinstance(a, dict) and a.get("type") == "hook_additional_context":
                t = "\n".join(str(x) for x in a.get("content") or [])
                if "Anamnesis Work briefing" in t or ("anamnesis checkpoint" not in t and "[checkpoint]" not in t):
                    continue
                while recent and recent[0][0] < now - 3600:
                    recent.popleft()
                total = sum(n for _, n in recent)
                out["checkpoints"] += 1
                out["latest>=200k"] += latest >= 200_000
                out["hour>=10M"] += total >= 10_000_000
                out["either"] += latest >= 200_000 or total >= 10_000_000
print(dict(out))
