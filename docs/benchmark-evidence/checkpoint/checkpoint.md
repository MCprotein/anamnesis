# Checkpoint benchmark

Generated: 2026-12-07T04:25:38.479Z
Schema: `anamnesis.checkpoint_benchmark.v1`
Status: all hook checks and wake bounds pass

This benchmark makes no model calls. Hook timings come from real hook processes.
Scenario counts come from the real checkpoint hook and wait code with a simulated clock.

## Environment

- Commit: `95681f61a32ca597b7fd11fd0c0c64236f2e1875`
- git version 2.50.1 (Apple Git-155); Node v26.12.1
- darwin/arm64 25.5.0; Apple M5 Pro, 18 CPUs, 64 GiB

## Hook cost

Each case runs 20 times in each of 3 rounds, after 1 warm-up run per round. Every round uses a new temporary git project and a new temporary `ANAMNESIS_HOME`.
A shim on `PATH` counts CLI launches. Time is the wall time of the whole hook process. p50/p95 pool all rounds; the spread is max minus min of the round p50 values.

| Case | Hook | CLI launches | p50 ms | p95 ms | Round p50 spread ms | Check |
|---|---|---:|---:|---:|---:|---|
| Empty Node process (floor) | `node -e ""` | 0/60 | 18.9 | 22.3 | 0.7 | pass |
| Work briefing, Work off (fast path) | `work-briefing.sh` | 0/60 | 37.1 | 41.5 | 4.1 | pass |
| Work briefing, Work on (CLI launched) | `work-briefing.sh` | 60/60 | 173.9 | 182.4 | 7.5 | pass |
| PostToolBatch, no checkpoint setting | `work-post-tool-batch.mjs` | 0/60 | 35 | 36.9 | 0.3 | pass |
| PostToolBatch, on, before the interval | `work-post-tool-batch.mjs` | 0/60 | 42.8 | 45.4 | 1.2 | pass |
| PostToolBatch, interval passed (injects) | `work-post-tool-batch.mjs` | 60/60 | 179.2 | 184.2 | 7.3 | pass |
| Stop, no checkpoint setting | `work-checkpoint-stop.mjs` | 0/60 | 22.8 | 23.9 | 0.5 | pass |
| Stop, checkpoint on, stop_continue false | `work-checkpoint-stop.mjs` | 0/60 | 23.4 | 25.4 | 1.1 | pass |
| Stop, on, last paragraph asks a question | `work-checkpoint-stop.mjs` | 0/60 | 22.6 | 24.4 | 1.6 | pass |
| Stop, on, held once (blocks) | `work-checkpoint-stop.mjs` | 60/60 | 177.6 | 191.4 | 9.3 | pass |

## Cumulative hook delay

Assumption: 60 tool batches per hour for 8 h (one per minute, a busy lead). One injection per interval is an upper bound; the simulation injected once. The held-Stop count is the largest of the 8-hour scenarios. Extra time is the p50 difference from the same hook without a checkpoint setting, measured in a one-commit repository; a large repository adds the fingerprint time (see below) to every held Stop and wake.

| Source | Count | Extra ms each | Extra seconds |
|---|---:|---:|---:|
| PostToolBatch, on, before the interval | 456 | 7.8 | 3.6 |
| PostToolBatch, interval passed | 24 | 144.2 | 3.5 |
| Stop, held once | 20 | 154.8 | 3.1 |
| Total over 8 h | | | 10.1 |

## Progress fingerprint cost

The held-Stop and wait paths compute a progress fingerprint with git (`HEAD` and `git status` for the project and up to 16 linked worktrees, 5000 ms budget). Each shape below is a new repository; about 1% of the files are modified in every worktree.

| Repository shape | Runs | p50 ms | p95 ms | max ms | Partial (budget reached or git timeout) |
|---|---:|---:|---:|---:|---:|
| 1 file, no linked worktree | 10 | 23.5 | 25.8 | 25.9 | 0/10 |
| 10000 files, no linked worktree | 10 | 38.6 | 41.8 | 43.2 | 0/10 |
| 10000 files, 16 linked worktrees | 10 | 523.4 | 550.4 | 560.6 | 0/10 |

## Scenario simulation

Policy (resolved from the fixture settings): interval `PT20M`, `stop_continue: true`, `wake_timer: true`, `max_unproductive: 3`, `max_idle_wakes: 6`.
Day scenarios last 8 h; night scenarios last 12 h. First lead turn 30 min, wake turn 3 min, turn after a held Stop 2 min, one tool batch per 1 min.
Teammate progress changes every 5 min. The day scenario event (quiet or pause) is at 60 min.

| Scenario | Hours | Injections | Held Stops | Wakes | Wakes after event | Last activation | Wake bound | End |
|---|---:|---:|---:|---:|---:|---:|---|---|
| Teammate worktrees change all session | 8 | 1 | 20 | 19 | 18 | 469 min | ≤ 24 (whole session; no idle limit while progress continues; one wake per interval at most) pass | session ended while a wait ran |
| All teammates go quiet after 1 h | 8 | 1 | 3 | 8 | 7 | 213 min | ≤ 7 (after event; one wake that sees the last change, then max_idle_wakes (6) idle wakes) pass | lead stopped; no wait running |
| git is slow; every fingerprint is partial | 8 | 1 | 1 | 6 | 5 | 167 min | ≤ 6 (whole session; a partial fingerprint counts as idle, so max_idle_wakes (6) wakes) pass | lead stopped; no wait running |
| `checkpoint pause` at 1 h, teammates still active | 8 | 1 | 2 | 1 | 0 | 55 min | ≤ 0 (after event; a paused session starts no wait; a running wait ends without output) pass | wait ended without output (user_paused) |
| Lead ends every turn with a question | 8 | 1 | 0 | 0 | 0 | 21 min | ≤ 0 (whole session; Stop is never held, so no wait starts) pass | lead stopped; no wait running |
| Unattended night, teammates keep changing | 12 | 1 | 30 | 30 | 30 | 719 min | ≤ 36 (whole session; no idle limit while progress continues; one wake per interval at most) pass | session ended while a wait ran |
| Unattended night, teammates quiet after the first turn | 12 | 1 | 1 | 6 | 6 | 167 min | ≤ 7 (after event; one wake that sees the last change, then max_idle_wakes (6) idle wakes) pass | lead stopped; no wait running |

A lead activation is one injected context, one held Stop, or one wake.

Assumptions:

- The lead follows every checkpoint text: after a held Stop it re-checks, starts `checkpoint wait` in the background if no wait runs yet, and stops. If a wait already runs, it does not start another.
- After a wake that says `To wait again`, the lead re-checks, starts the next wait, and stops.
- Each wake turn has a new prompt_id, so a held Stop in an earlier turn does not suppress a new one.
- Claude Code sets stop_hook_active on the Stop that follows a held Stop, so that Stop is allowed.
- Teammate progress is injected as a progress fingerprint; git is not run in the simulation.
- The simulation calls the hook handlers directly once per tool batch. The wrapper's file-based due check is not simulated; it uses the same next_probe_at and last_checkpoint_at values, so the counts are the same.
- Night scenarios: the user gives one task, then no human input arrives for 12 h. In the quiet night, teammates stop changing when the first lead turn ends.

<details>
<summary>Event timelines (minute: event)</summary>

- `steady_progress`: 21 inject, 30 hold, 52 WAKE, 55 hold, 75 WAKE, 78 hold, 98 WAKE, 101 hold, 121 WAKE, 124 hold, 144 WAKE, 147 hold, 167 WAKE, 170 hold, 190 WAKE, 193 hold, 213 WAKE, 216 hold, 236 WAKE, 239 hold, 259 WAKE, 262 hold, 282 WAKE, 285 hold, 305 WAKE, 308 hold, 328 WAKE, 331 hold, 351 WAKE, 354 hold, 374 WAKE, 377 hold, 397 WAKE, 400 hold, 420 WAKE, 423 hold, 443 WAKE, 446 hold, 466 WAKE, 469 hold
- `quiet_after_1h`: 21 inject, 30 hold, 52 WAKE, 55 hold, 60 QUIET, 75 WAKE, 78 hold, 98 WAKE, 121 WAKE, 144 WAKE, 167 WAKE, 190 WAKE, 213 WAKE
- `slow_git_partial`: 21 inject, 30 hold, 52 WAKE, 75 WAKE, 98 WAKE, 121 WAKE, 144 WAKE, 167 WAKE
- `paused_after_1h`: 21 inject, 30 hold, 52 WAKE, 55 hold, 60 PAUSE, 75 silent-end
- `lead_asks_question`: 21 inject
- `night_with_progress`: 21 inject, 30 hold, 52 WAKE, 55 hold, 75 WAKE, 78 hold, 98 WAKE, 101 hold, 121 WAKE, 124 hold, 144 WAKE, 147 hold, 167 WAKE, 170 hold, 190 WAKE, 193 hold, 213 WAKE, 216 hold, 236 WAKE, 239 hold, 259 WAKE, 262 hold, 282 WAKE, 285 hold, 305 WAKE, 308 hold, 328 WAKE, 331 hold, 351 WAKE, 354 hold, 374 WAKE, 377 hold, 397 WAKE, 400 hold, 420 WAKE, 423 hold, 443 WAKE, 446 hold, 466 WAKE, 469 hold, 489 WAKE, 492 hold, 512 WAKE, 515 hold, 535 WAKE, 538 hold, 558 WAKE, 561 hold, 581 WAKE, 584 hold, 604 WAKE, 607 hold, 627 WAKE, 630 hold, 650 WAKE, 653 hold, 673 WAKE, 676 hold, 696 WAKE, 699 hold, 719 WAKE, 722 hold
- `night_quiet`: 21 inject, 30 QUIET, 30 hold, 52 WAKE, 75 WAKE, 98 WAKE, 121 WAKE, 144 WAKE, 167 WAKE

</details>

## Token estimate

These figures are the price of letting the lead continue without a human. They are not savings: with no human, hand-typed checks do not happen at all.

- Rough estimate: a wake or a held Stop starts a new model turn, and each is priced at the median cost of one hand-typed check. A median is not an upper bound, and a held Stop that follows a check in the same turn may cost less; neither was measured.
- An injection rides on a turn that is already running, so it adds the extra tool calls of the check, not a new turn. The injection column still uses the full median check price, so it is likely too high.
- Projection to the longest observed gap without hand input (44 h). A scenario that stopped by itself keeps its count; a scenario that was still waking at the end is scaled linearly.
- One check = 850k input and 2.8k output tokens (external median).

| Scenario | Hours | Wakes | Held Stops | New-turn input | New-turn output | Injections | Injection input at full price | New turns over 44 h | New-turn input over 44 h |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `steady_progress` | 8 | 19 | 20 | 33.15M | 109.2k | 1 | 850k | 215 (linear) | 182.75M |
| `quiet_after_1h` | 8 | 8 | 3 | 9.35M | 30.8k | 1 | 850k | 11 (stopped) | 9.35M |
| `slow_git_partial` | 8 | 6 | 1 | 5.95M | 19.6k | 1 | 850k | 7 (stopped) | 5.95M |
| `paused_after_1h` | 8 | 1 | 2 | 2.55M | 8.4k | 1 | 850k | 3 (stopped) | 2.55M |
| `lead_asks_question` | 8 | 0 | 0 | 0 | 0 | 1 | 850k | 0 (stopped) | 0 |
| `night_with_progress` | 12 | 30 | 30 | 51.00M | 168k | 1 | 850k | 220 (linear) | 187.00M |
| `night_quiet` | 12 | 6 | 1 | 5.95M | 19.6k | 1 | 850k | 7 (stopped) | 5.95M |

Hand-typed references:

| Reference | Checks | Input | Output |
|---|---:|---:|---:|
| Hand-typed checks at the observed rate (180 / 178 h) over 8 h | 8.1 | 6.88M | 22.7k |
| One hand-typed check per median gap (20 min) over 8 h | 24 | 20.40M | 67.2k |
| Hand-typed checks during the longest gap (44 h, nobody present) | 0 | 0 | 0 |

## External baseline (not simulated)

External measurement from one private multi-agent session. The raw records are not published. All values are approximate.

- Hand-typed check prompts: 180 in 178 h of one session.
- Gap between check prompts: median 20 min (p25 8.7 min, p75 20 min). 3 gaps were longer than 60 min; the longest was about 44 h.
- One check: median 3 model calls, about 850k input tokens (cache read median about 800k), about 2.8k output tokens.
- Checks used 2.5% of the session input.
- Per-check cost and share were measured on a subset of 64 checks, not on all 180.
- One ordinary user turn in the same session: median about 730k input and 1.4k output tokens.

## Limits

- Real model compliance is not measured. The simulated lead follows every checkpoint text.
- Whether Claude Code gives a wake turn a new `prompt_id` is not confirmed. If it reuses the id, fewer Stops are held.
- All timings come from one machine. Compare p50/p95 values only with each other on the same machine.
- The external baseline is one private session. Its values are approximate.
- While teammates keep making progress, nothing limits the number of wakes; only `checkpoint pause` or turning the checkpoint off stops them.
- The token figures multiply an external median by simulated counts. They are not measured costs and not billing claims.
- Codex and Cursor are not measured.

## Reproduce

```bash
npm run build
npx tsx cli/src/index.ts benchmark checkpoint --runs 20 --rounds 3 --write
```

`npm run benchmark:checkpoint` runs both steps with the default values.
