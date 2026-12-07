# Checkpoint benchmark

Generated: 2026-12-07T04:07:12.383Z
Schema: `anamnesis.checkpoint_benchmark.v1`
Environment: Node v26.12.1, darwin/arm64
Status: all hook checks and wake bounds pass

This benchmark makes no model calls. Hook timings come from real hook processes.
Scenario counts come from the real checkpoint hook and wait code with a simulated clock.

## Hook cost

Each case runs 20 times after 1 warm-up run in a temporary git project with a temporary `ANAMNESIS_HOME`.
A shim on `PATH` counts CLI launches. Time is the wall time of the whole hook process.

| Case | Hook | CLI launches | p50 ms | p95 ms | Check |
|---|---|---:|---:|---:|---|
| Empty Node process (floor) | `node -e ""` | 0/20 | 18.4 | 20.2 | pass |
| Work briefing, Work off (fast path) | `work-briefing.sh` | 0/20 | 35 | 37.6 | pass |
| Work briefing, Work on (CLI launched) | `work-briefing.sh` | 20/20 | 161.5 | 182.6 | pass |
| PostToolBatch, no checkpoint setting | `work-post-tool-batch.mjs` | 0/20 | 32.6 | 35.4 | pass |
| PostToolBatch, on, before the interval | `work-post-tool-batch.mjs` | 0/20 | 41.1 | 45.7 | pass |
| PostToolBatch, interval passed (injects) | `work-post-tool-batch.mjs` | 20/20 | 170.7 | 179.8 | pass |
| Stop, stop_continue off | `work-checkpoint-stop.mjs` | 0/20 | 21.4 | 23.7 | pass |
| Stop, on, last paragraph asks a question | `work-checkpoint-stop.mjs` | 0/20 | 22.5 | 23.7 | pass |
| Stop, on, held once (blocks) | `work-checkpoint-stop.mjs` | 20/20 | 175.1 | 189.6 | pass |

## Scenario simulation

Policy: interval `PT20M`, `stop_continue: true`, `wake_timer: true`, `max_unproductive: 3`, `max_idle_wakes: 6`.
Session: 8 h. First lead turn 30 min, wake turn 3 min, turn after a held Stop 2 min, one tool batch per 1 min.
Teammate progress changes every 5 min. The scenario event (quiet or pause) is at 60 min.

| Scenario | Injections | Held Stops | Wakes | Wakes after event | Lead activations | Last activation | Wake bound | End |
|---|---:|---:|---:|---:|---:|---:|---|---|
| Teammate worktrees change all session | 1 | 20 | 19 | 18 | 40 | 469 min | ≤ 24 (whole session; no idle limit while progress continues; one wake per interval at most) pass | session ended while a wait ran |
| All teammates go quiet after 1 h | 1 | 3 | 8 | 7 | 12 | 213 min | ≤ 7 (after event; one wake that sees the last change, then max_idle_wakes (6) idle wakes) pass | lead stopped; no wait running |
| git is slow; every fingerprint is partial | 1 | 1 | 6 | 5 | 8 | 167 min | ≤ 6 (whole session; a partial fingerprint counts as idle, so max_idle_wakes (6) wakes) pass | lead stopped; no wait running |
| `checkpoint pause` at 1 h, teammates still active | 1 | 2 | 1 | 0 | 4 | 55 min | ≤ 0 (after event; a paused session starts no wait; a running wait ends without output) pass | wait ended without output (user_paused) |
| Lead ends every turn with a question | 1 | 0 | 0 | 0 | 1 | 21 min | ≤ 0 (whole session; Stop is never held, so no wait starts) pass | lead stopped; no wait running |

A lead activation is one injected context, one held Stop, or one wake.

Assumptions:

- The lead follows every checkpoint text: after a held Stop it re-checks, starts `checkpoint wait` in the background, and stops.
- After a wake that says `To wait again`, the lead re-checks, starts the next wait, and stops.
- Each wake turn has a new prompt_id, so a held Stop in an earlier turn does not suppress a new one.
- Claude Code sets stop_hook_active on the Stop that follows a held Stop, so that Stop is allowed.
- Teammate progress is injected as a progress fingerprint; git is not run in the simulation.

<details>
<summary>Event timelines (minute: event)</summary>

- `steady_progress`: 21 inject, 30 hold, 52 WAKE, 55 hold, 75 WAKE, 78 hold, 98 WAKE, 101 hold, 121 WAKE, 124 hold, 144 WAKE, 147 hold, 167 WAKE, 170 hold, 190 WAKE, 193 hold, 213 WAKE, 216 hold, 236 WAKE, 239 hold, 259 WAKE, 262 hold, 282 WAKE, 285 hold, 305 WAKE, 308 hold, 328 WAKE, 331 hold, 351 WAKE, 354 hold, 374 WAKE, 377 hold, 397 WAKE, 400 hold, 420 WAKE, 423 hold, 443 WAKE, 446 hold, 466 WAKE, 469 hold
- `quiet_after_1h`: 21 inject, 30 hold, 52 WAKE, 55 hold, 60 QUIET, 75 WAKE, 78 hold, 98 WAKE, 121 WAKE, 144 WAKE, 167 WAKE, 190 WAKE, 213 WAKE
- `slow_git_partial`: 21 inject, 30 hold, 52 WAKE, 75 WAKE, 98 WAKE, 121 WAKE, 144 WAKE, 167 WAKE
- `paused_after_1h`: 21 inject, 30 hold, 52 WAKE, 55 hold, 60 PAUSE, 75 silent-end
- `lead_asks_question`: 21 inject

</details>

## Token estimate

Upper estimate: every lead activation (wake, held Stop, or injected context) costs one median manual check.
One activation = 850k input and 2.8k output tokens (external median, see below).

| Scenario or reference | Activations or checks | Input tokens | Output tokens |
|---|---:|---:|---:|
| `steady_progress` (simulated) | 40 | 34.00M | 112k |
| `quiet_after_1h` (simulated) | 12 | 10.20M | 33.6k |
| `slow_git_partial` (simulated) | 8 | 6.80M | 22.4k |
| `paused_after_1h` (simulated) | 4 | 3.40M | 11.2k |
| `lead_asks_question` (simulated) | 1 | 850k | 2.8k |
| Observed manual rate (180 prompts / 178 h) over 8 h (manual reference) | 8.1 | 6.88M | 22.7k |
| One manual check per median gap (20 min) over 8 h (manual reference) | 24 | 20.40M | 67.2k |

## External baseline (not simulated)

External measurement from one private multi-agent session. The raw records are not published. All values are approximate.

- Hand-typed check prompts: 180 in 178 h of one session.
- Gap between check prompts: median 20 min (p25 8.7 min, p75 20 min). 3 gaps were longer than 60 min; the longest was about 44 h.
- One check: median 3 model calls, about 850k input tokens (cache read median about 800k), about 2.8k output tokens.
- Checks used 2.5% of the session input (measured over 64 checks).
- One ordinary user turn in the same session: median about 730k input and 1.4k output tokens.

## Limits

- Real model compliance is not measured. The simulated lead follows every checkpoint text.
- Whether Claude Code gives a wake turn a new `prompt_id` is not confirmed. If it reuses the id, fewer Stops are held.
- Hook timings come from one machine and a one-commit repository. Larger repositories and more worktrees make the git progress check slower.
- The token estimate multiplies external medians by simulated counts. It is not a measured cost and not a billing claim.
- Codex and Cursor are not measured.

## Reproduce

```bash
npm run build
npx tsx cli/src/index.ts benchmark checkpoint --runs 20 --write
```

`npm run benchmark:checkpoint` runs both steps with 20 runs.
