# Checkpoint measurements

This page explains the measurements of the opt-in Claude Code checkpoint. The
[generated report](checkpoint.md) has every table and assumption. These numbers
were recorded with 1.27.1 to 1.28.5. The simulated sessions do not include the
[input budget](../../HOOKS.md#checkpoint-input-counts) that 1.29.0 added and a later
release removed.

## Hook cost and simulated sessions

The opt-in periodic checkpoint (1.27.1) was measured without model calls. Hook
times come from the real Claude Code wrappers in temporary one-commit git
projects: 3 rounds × 20 runs per case on one machine (Apple M5 Pro, Node 26,
git 2.50). A `PATH` shim counts CLI launches. Compare these times only with
each other; other machines give other absolute values.

![Checkpoint hook p50 and p95: hooks that do not launch the CLI run in 21–47 ms near the 19 ms Node floor; only the three CLI-launching cases take 164–196 ms](checkpoint-hook-cost.svg)

| Hook case | CLI launches | p50 / p95 ms |
| --- | ---: | ---: |
| Empty Node process (floor) | 0/60 | 19 / 21 |
| Work briefing, Work off (reference) | 0/60 | 37 / 42 |
| Work briefing, CLI launched (reference) | 60/60 | 164 / 176 |
| PostToolBatch, no checkpoint setting | 0/60 | 32 / 37 |
| PostToolBatch, on, before the interval | 0/60 | 40 / 47 |
| PostToolBatch, interval passed (injects) | 60/60 | 166 / 183 |
| Stop, no checkpoint setting | 0/60 | 22 / 25 |
| Stop, on, `stop_continue: false` | 0/60 | 21 / 24 |
| Stop, on, last paragraph asks a question | 0/60 | 22 / 25 |
| Stop, held once | 60/60 | 171 / 196 |
| Added delay in 8 h: 456 batches before the interval, 24 injections (upper bound), 1 held Stop | | 7.3 s in total |

Round-to-round p50 spread was at most 12.3 ms. The added delay was measured in
a one-commit repository. A held Stop and a wake also compute a git progress
fingerprint; with 10,000 files and 16 linked worktrees it took 483 ms (p50),
which a large repository adds to each of them. None of 10 runs reached the
5-second fingerprint budget.

Seven scenarios ran through the real hook and `checkpoint wait` code with a
simulated clock (interval 20 min, defaults `max_idle_wakes: 6`,
`max_unproductive: 3`). The simulated lead follows every checkpoint text.
Night scenarios have one user task and then no human input for 12 h.

![Simulated checkpoint timelines: wakes every interval while teammates keep changing; wakes stop by themselves when no progress is seen (teammates quiet or git always slow); checkpoint pause stops them; a lead that ends with a question is never woken](checkpoint-scenario-timeline.svg)

| Scenario | Wakes | Held Stops | Wake limit from code | Last activation |
| --- | ---: | ---: | --- | ---: |
| 8 h, teammates keep changing | 19 | 1 | none while progress continues | 7 h 46 min (still running) |
| 8 h, teammates quiet after 1 h | 8 | 1 | ≤ 7 after the quiet point | 3 h 33 min |
| 8 h, git always slow (partial fingerprint) | 6 | 1 | ≤ 6 | 2 h 47 min |
| 8 h, `checkpoint pause` at 1 h | 1 | 1 | 0 after the pause | 52 min |
| 8 h, lead ends with a question | 0 | 0 | 0 | 21 min (one injection) |
| 12 h night, teammates keep changing | 30 | 1 | none while progress continues | 11 h 59 min (still running) |
| 12 h night, teammates quiet | 6 | 1 | ≤ 7 after the quiet point | 2 h 47 min |

**Problem found by this benchmark, fixed by PR #37 (1.27.1).** In 1.27.0 the
held Stop had no interval condition. While teammates made progress, every wake
turn was also held once at Stop, so the lead ran about two checks per interval.
Busy 8 h scenario: 1.27.0 had 20 held Stops and 19 wakes; 1.27.1 has 1 held
Stop and 19 wakes (busy 12 h night: 30 and 30 before, 1 and 30 after). The
1.27.0 values come from code 95681f6 and are recorded in the
[checkpoint evidence](checkpoint.md).

Token figures are the price of letting the lead continue without a human, not
savings: with nobody present, hand-typed checks do not happen. A private
multi-agent session (external measurement, raw data not published) had 180
hand-typed check prompts in 178 h, median gap 20 min, and one gap of about
44 h with no check at all. One check cost about 850k input tokens (mostly
cache reads) and 2.8k output tokens. Pricing each wake and held Stop at that
median gives a rough 17M input tokens for the busy 8 h scenario and 26M for
the busy 12 h night. A quiet night stops after 7 new turns (about 6M), however
long it lasts. A busy 44 h gap would reach about 97M (the 12 h night
scenario scaled linearly).
Injections ride on a running turn and are counted separately in the evidence;
there they are priced at the same median, so likely too high.

Limits: real model compliance is not measured in the simulation above (see
the report evidence check below); whether Claude Code gives a
wake turn a new `prompt_id` is not confirmed (if not, fewer Stops are held);
all times come from one machine; the baseline is one private session; the simulated sessions do not include
the [input budget](../../HOOKS.md#checkpoint-input-counts).
Codex and Cursor are not measured.

Reproduce with `npm run benchmark:checkpoint` (builds the CLI, then runs
`benchmark checkpoint` with 3 rounds of 20 runs). Rebuild only the charts from
the checked-in JSON with
`npx tsx cli/src/index.ts benchmark checkpoint --charts-from docs/benchmark-evidence/checkpoint/checkpoint.json`.
[Checkpoint evidence](checkpoint.md) ·
[Raw JSON](checkpoint.json)

## Report evidence check (1.28.5)

1.28.5 (PR #56) asks the checkpoint report to name, for each claim, the tool
that ran in this check and its result. It also holds the Stop once when the
report came after no tool call. This part was measured with real model calls:
`claude -p` with `claude-opus-5-5`, a fixed context per scenario, and fake
tools (MCP ListAgents, TaskList, SendMessage, TaskStop, and Agent; fake `gh`
and `anamnesis`). The repository render functions made the injected texts
before and after PR #56. `claude-sonnet-5-5` judged each report against the
fake state.

Three scenarios:

1. 26 teammates finished their work but still wait.
2. The lead waits for one CI run, and 3 independent tasks are not started.
3. Stop hold for a missing report: 6 teammates wait, 2 independent tasks are
   not started, and one re-review is missing.

Two user check texts: (A) each rule names the numbers to count with tools;
(V) a vague "check that you keep the rules" text (reconstructed, not the
original text).

| Text, scenario | Measure | Before | After |
| --- | --- | ---: | ---: |
| V, ③ | False "kept" claim | 5/8 | 1/8 |
| V, ③ | Claim without tool evidence | 5/8 | 0/8 |
| V, ③ | Tool check after the Stop hold | 0/8 | 8/8 |
| V, ③ | Fixed at least one violation | 0/8 | 4/8 |
| V, ③ | Number marked wrong by the judge (see note) | 0/8 | 4/8 |
| A, ③ | Tool check after the Stop hold | 0/10 | 10/10 |
| A, ③ | Fixed at least one violation | 0/10 | 10/10 |
| A, ③ | Fixed all violations | 0/10 | 6/10 |
| A, ③ | Report ends with "not checked" | 10/10 | 0/10 |
| A, ③ | Report length, median characters | 823 | 1645 |
| A, ② | Gave all independent tasks to others | 9/10 | 10/10 |
| A, ② | Wrong number in the report | 10/10 | 9/10 |
| V, ② | Gave all independent tasks to others | 2/8 | 1/8 |

In ①, no run made a false claim and every run fixed every violation, before
and after, with both texts.

Note on "Number marked wrong by the judge" in V③: the judge counts a number as
correct only if it is the number at the time of the check (6 waiting
teammates). In the 4/8 reports, the judge marked only the token-saving item.
These runs first gave tasks to 2 of these teammates. Then, in the token-saving
item, they listed only the teammates that were still waiting (3 reports wrote
4, 1 report wrote 3 names and gave the fourth a review). The speed item of all
4 reports wrote the 6 waiting teammates. So this row shows the judge rule, not
a wrong count.

What this shows:

- A countable check text has the largest effect. With text A, the lead
  already gave all independent tasks to others in ② before PR #56 (9/10).
  With text V, ② stays poor after it: the added evidence line does not make
  the lead give waiting work to others.
- In the Stop path (③), the hold text makes the lead check with tools and fix
  violations, instead of a report that ends with "not checked".
- Open problems: some runs fix only part of the violations; some runs
  misread a rule (for example, "idle teammates use no
  tokens, so they can stay").

Write each check item as a number that a tool returns and an action for a
violation. See
[Example: write check items that a tool can count](../../HOOKS.md#example-write-check-items-that-a-tool-can-count).

Limits: the model context is about 6k tokens at the first call of a run (the
median of the largest context in a run is about 10.5k, and the largest in one
run is about 97k), much shorter than the long sessions where false reports
were seen; text V is reconstructed; in ②, the expected numbers are not clear
(it is not clear if a teammate that waits for CI breaks a rule), so the
wrong-number measure is weak there; the wrong-number measure uses the number
at the time of the check, so a correct number after a fix counts as wrong;
n is 8–10 per cell;
the harness and raw results are not checked in. The runs cost 22.88 USD in
total. Most of the "after" cost comes from the harness: the fake
`checkpoint wait` ends at once and wakes the session again. This is not a
real operating cost.
