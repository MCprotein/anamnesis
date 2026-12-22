import re
import sys
from collections import defaultdict

g = defaultdict(lambda: [0, 0, 0.0, 0.0, 0.0])
for line in open(sys.argv[1], encoding="utf-8"):
    m = re.match(r"(lead|sub:.*?): n=(\d+) calls=(\d+) total=([\d.]+)M .*avg_in=(\d+)K cache_write=([\d.]+)M first_in median=(\d+)K", line)
    if not m:
        continue
    k, n, calls, total, avg, cw, first = m[1], int(m[2]), int(m[3]), float(m[4]), float(m[5]), float(m[6]), float(m[7])
    name = k if k == "lead" else {"sub:fork": "fork", "sub:general-purpose": "general-purpose", "sub:no-meta": "no-meta"}.get(k, "named/other")
    a = g[name]
    a[0] += n; a[1] += calls; a[2] += total; a[3] += min(first, avg) * calls / 1000; a[4] += cw
t = sum(a[2] for a in g.values())
for k, a in sorted(g.items(), key=lambda x: -x[1][2]):
    print(f"{k}: n={a[0]} calls={a[1]} total={a[2]:.0f}M share={a[2]/t:.1%} avg={a[2]/a[1]*1000:.0f}K start_part={a[3]/a[2]:.0%} cache_write={a[4]:.0f}M")
print("total M", round(t))
