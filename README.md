# anamnesis

> **Portable project memory for AI coding agents.**
> Keep Claude Code, Codex, and Cursor aligned without re-explaining the project every session.

[![release checks](https://github.com/MCprotein/anamnesis/actions/workflows/publish.yml/badge.svg)](https://github.com/MCprotein/anamnesis/actions/workflows/publish.yml)
[![npm](https://img.shields.io/npm/v/@mcprotein/anamnesis?registry_uri=https%3A%2F%2Fregistry.npmjs.org)](https://www.npmjs.com/package/@mcprotein/anamnesis)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Every new agent session starts with partial memory. Tool switches make it worse:
Claude Code, Codex, and Cursor expose different context, hook, skill, and command
surfaces.

anamnesis keeps one project-owned source of truth and renders it onto each tool.
It manages context, ontology, active handoffs, Work state, hooks, and skills while
preserving user-authored content.

## Why use it

- **Continue instead of re-briefing.** Active Work, requirements, evidence, and
  handoffs survive compaction, new sessions, and agent switches.
- **One configuration, multiple agents.** The same `Agentfile` drives Claude
  Code, Codex, and Cursor integrations.
- **Bounded context.** Startup stays compact; detailed facts remain retrievable
  through source pointers.
- **Safe updates.** Dry-runs, managed regions, drift detection, backups, and an
  explicit executable-adapter gate protect local edits.
- **Evidence-backed claims.** Public benchmarks use sanitized fixtures, retain
  reproducible evidence, and state the limits of each comparison.

## Retrieval batching: GPT-6 Astra / high

The **unreleased base v29 candidate** skips redundant discovery and batches
already-required retrieval with independent startup checks. Compared with the
released 1.24.3 policy, known-source edits used **27.8% fewer total tokens** and
missing/stale-evidence edits used **36.4% fewer** in this controlled pilot.
All **22/22 executions** passed task correctness and original-source checks.

![GPT-6 Astra high-reasoning pilot: token and elapsed-time changes for four scenarios; all 22 task and source checks passed](docs/benchmark-evidence/retrieval-batching-candidate/retrieval-batching-summary.svg)

| Scenario | Paired runs | Mean total tokens | Mean elapsed time |
| --- | ---: | ---: | ---: |
| Known-source read | 3 pairs / 6 runs | -0.6% | +6.9% |
| Known-source edit | 3 pairs / 6 runs | **-27.8%** | -25.6% |
| Missing / stale evidence | 3 pairs / 6 runs | **-36.4%** | -5.2% |
| Missing-path recovery holdout | 2 pairs / 4 runs | +0.4% | +4.0% |

**Measured with `gpt-6-astra`, reasoning effort `high`; low was not tested.**
Changes compare arithmetic means, including cached input tokens, and are not
billing savings. The retrieval engine is fixed at 1.24.3; only shared AGENTS
policy varies. Small fixtures, uncontrolled caches, and overlapping executions
limit generalization, especially timing. Native startup-hook efficiency and
multi-turn behavior are not measured. Required searches and source reads remain.

[Results and limitations](docs/benchmark-evidence/retrieval-batching-candidate/README.md) ·
[Raw measurements](docs/benchmark-evidence/retrieval-batching-candidate/results.json) ·
[Rebuild chart without model calls](docs/benchmark-evidence/retrieval-batching-candidate/render-chart.py)

<details>
<summary>Earlier Astra studies — different baselines and metrics</summary>

### Personal and team instructions

Keep shared constraints in the repository's `AGENTS.md`. Put personal rules in
`~/.anamnesis/instructions/common.md` outside the checkout. Run
`anamnesis context user-instructions` to preview and add `--apply` to sync
after each edit. Claude imports the file. Codex receives a managed copy.
Only existing standard home directories are targeted. Check the reported
missing clients and active profile before applying. A separate Codex profile
must link to the standard file. A custom Claude profile must import the
standard user file. Restart the client session to pick up changes.

The command reads the root project AGENTS.md for size and matching line
numbers (normalized whitespace, at least 20 characters). It never rewrites
project rules. Review differences in scope and obligations before treating
similar instructions as duplicates. To remove the integration, remove only
the marked user blocks from the two home files. Keep the common file until
both are removed. Each home file is replaced separately. If interrupted,
preview again before retrying.

### Earlier Astra instruction-efficiency studies

Version 1.24 reduces Codex fallback context and repeated startup
reads while preserving full procedures, source evidence and adapter permissions.
Its read-only `anamnesis context audit-instructions` command reports instruction
size, recorded ownership, drift and literal duplicates; it does not automatically
rewrite instructions or control model settings. See [usage and scope](docs/INSTRUCTION-AUDIT.md).

A frozen Astra/high study passed all 66 executions. On fresh reserved tasks,
median paired total tokens fell **18.2%**, while elapsed time rose **1.8%** within
the predeclared non-regression gate. Both arms used anamnesis with Work capture
and Stop reminders disabled; this is not an on/off or whole-stack speed claim.
A separate four-run Work completion follow-up measured **17.4% fewer total tokens**
and **11.2% less time** versus its preceding repair, with correct state recovery.
That small, tuned comparison is not independent holdout evidence, and uncached
input increased 0.8%. Earlier Luna/Terra/Sol results above are separate studies.

![Astra paired benchmark changes: fresh reserved tokens -18.2%, time +1.8%; separate tuned follow-up tokens -17.4%, time -11.2%](docs/benchmark-evidence/instruction-efficiency/astra-loop-2026-09-07/astra-summary.svg)

| Study | Paired executions | Total tokens | Elapsed time |
| --- | ---: | ---: | ---: |
| V6 development | 9 pairs / 18 runs | -26.7% | -2.3% |
| V6 fresh reserved | 24 pairs / 48 runs | -18.2% | +1.8% |
| V8 vs V7 tuned follow-up | 2 pairs / 4 runs | -17.4% | -11.2% |

Changes are medians of per-pair ratios, not ratios of aggregate totals.
Reserved tasks were outcome-unseen, not content-blind. The full report discloses
the post-measurement evaluator correction and preserves failed revisions.
[Rebuild the chart](docs/benchmark-evidence/instruction-efficiency/astra-loop-2026-09-07/render-chart.py)
from the checked-in JSON; this does not execute models.

[Full Astra results, failed revisions and limitations](docs/benchmark-evidence/instruction-efficiency/astra-loop-2026-09-07/README.md)

</details>

## Measured Work continuity

The latest published real-Codex benchmark compares Work disabled and enabled
across six continuity scenarios and nine paired repetitions per scenario.
Correction turns are charged to the condition that needed them.

![Work continuity real Codex A/B summary](docs/benchmark-evidence/work-agent-ab/work-agent-ab-summary.svg)

| Published strict 9-pair benchmark | Change with Work |
| --- | ---: |
| Average total tokens/run | **-50.30%** |
| Average elapsed time/run | **-44.19%** |
| Status recall | **72.59% → 100%** |
| Re-explained requirements/run | **17.11 → 0.33** |

Both conditions retained 100% completion and gate correctness; Work also reached
100% requirement and summary recall with no hallucinated or duplicate
requirements. The strict contract passed all six scenarios (108 initial calls,
153 including bounded corrections). See the
[scenario evidence](docs/benchmark-evidence/work-agent-ab/README.md) and
[methodology](docs/AGENT-TASK-BENCHMARKS.md).

The same six-scenario diagnostic (`n=3`) reproduced the overall direction on
two additional models:

| Cross-model diagnostic | Tokens/run | Elapsed/run | Enabled status recall | Token pair wins |
| --- | ---: | ---: | ---: | ---: |
| `gpt-5.6-terra` | **-50.80%** | **-44.56%** | **100%** | **18/18** |
| `gpt-5.6-sol` | **-53.76%** | **-50.97%** | **100%** | **18/18** |

Scenario variance remains material — Terra delegation/review was nearly flat
at -0.19% while Sol reached -50.02% — so Luna `n=9` remains the strict baseline
and both `n=3` runs are directional cross-model evidence.

![Luna strict plus Terra and Sol diagnostic token savings by scenario](docs/benchmark-evidence/work-agent-ab/work-agent-ab-cross-model.svg)

[Terra diagnostic evidence](docs/benchmark-evidence/work-agent-ab/terra-3pair/README.md) ·
[Sol diagnostic evidence](docs/benchmark-evidence/work-agent-ab/sol-3pair/README.md)

### Parallel-agent benchmark

The latest bounded Luna diagnostic measured three paired, externally
orchestrated pipelines: leader planning, two concurrent children,
authoritative review, and final integration. Both conditions were exact in all
three pairs, while Work reduced paired total-token p50 by **1.19%** (90%
bootstrap upper bound **-0.98%**), combined-child tokens by **2.78%**, and
reviewer tokens by **0.27%**. Critical-path p50 was **+0.64%** and passed its
preregistered non-regression gate. The 24-call harness, quality, stage-cost,
latency, and diagnostic-efficiency contracts all passed. This is a small,
scenario-bounded efficiency signal—not a release-quality or general native
subagent performance claim.

![Parallel-agent Luna V10 diagnostic](docs/benchmark-evidence/work-parallel-agent-ab/v10-shadow/work-parallel-agent-ab-summary.svg)

[V10 diagnostic evidence](docs/benchmark-evidence/work-parallel-agent-ab/v10-shadow/README.md) ·
[Parallel-agent methodology and historical evidence](docs/benchmark-evidence/work-parallel-agent-ab/README.md)

### Checkpoint benchmark

The opt-in periodic checkpoint (1.27.1) was measured without model calls. Hook
times come from the real Claude Code wrappers in temporary one-commit git
projects: 3 rounds × 20 runs per case on one machine (Apple M5 Pro, Node 26,
git 2.50). A `PATH` shim counts CLI launches. Compare these times only with
each other; other machines give other absolute values.

![Checkpoint hook p50 and p95: hooks that do not launch the CLI run in 21–47 ms near the 19 ms Node floor; only the three CLI-launching cases take 164–196 ms](docs/benchmark-evidence/checkpoint/checkpoint-hook-cost.svg)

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

![Simulated checkpoint timelines: wakes every interval while teammates keep changing; wakes stop by themselves when no progress is seen (teammates quiet or git always slow); checkpoint pause stops them; a lead that ends with a question is never woken](docs/benchmark-evidence/checkpoint/checkpoint-scenario-timeline.svg)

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
[checkpoint evidence](docs/benchmark-evidence/checkpoint/checkpoint.md).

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
all times come from one machine; the baseline is one private session; the simulated sessions do not include the input budget described below.
Codex and Cursor are not measured.

### Terminal monitor

Run `anamnesis monitor` in a second terminal at the project root. No tmux
or model calls are needed. Use `--project-root PATH` to select another
project and `--once` for a snapshot. The display refreshes every five seconds.
Overview (1) and Work (2/w) show open units. In Work, click a title or
press Enter to expand or fold its rows in place. Multiple units and evidence
sections can stay open. Use ↑/↓ or j/k to select rows and n/p to jump between
units. Esc folds the focused detail or moves up to its parent.
Each unit starts with unfinished rows. Click its filter directly or use t (all),
u (unfinished), b (blocked), v (awaiting verification) or g (goals). The six
status counts include waived tasks and show goals separately.
Use 3/a/s for the combined agent and shell view, Tab to
switch views, Page Up/Down to move faster, r to refresh and q to exit.
In terminals supporting SGR mouse reports, click tabs, work cards or
requirement rows and use the wheel to navigate. Enter or Space toggles
details inline. Wide terminals show activity side by side. The plain --once output includes archived work.
The Work view reads the ledger and optional `monitor.json` goal_ids.
Verification and estimates exclude goals, waived and blocked tasks.
The estimate weights verified, implemented, in-progress and pending tasks
at 1, 0.7, 0.3 and 0. Orca CLI reports task and terminal states separately.
It can show a limited recent page. Git worktrees are included.

Run `anamnesis monitor --codex-usage` to add a usage row while the monitor
is open. It reads the active Codex account's weekly remaining percentage
via the local Codex app server every three minutes (amber at 50% or less,
red at 40% or less). Missing weekly data is shown as unknown. No model
turn, checkpoint, account change or automatic stop is scheduled.

The separate 60-minute totals use cumulative token deltas from local
Codex rollout files under `$CODEX_HOME/sessions` (default `~/.codex/sessions`).
They include available subagent logs and cached input once. Attribution
uses the starting directory and known worktrees. Shared history can span
accounts. Archived or missing logs are excluded. A partial indicator flags
detected gaps or unfinished reads. Only complete lines are processed, up to
256 MiB per refresh. Session metadata and usage counters stay in memory.
Raw counts do not predict subscription charges. Omit the flag to disable
both reads.

For native Codex events, run `anamnesis monitor --codex-hooks` with the
installed CLI. Review and append its four arrays to the matching events in
`$CODEX_HOME/hooks.json`, preserving other entries. Review trust in Codex
and start a new session. Regenerate the entries if Node or the install moves.
This opt-in collector stores hashed identifiers, timestamps, role or simple
command names in `~/.anamnesis/monitor`. It never reads transcripts.
A stop event does not establish resource release. Unpaired starts remain
visible, including missed stops. Paired records are hidden after a day and
pruned periodically. The monitor cannot stop agents or terminals.

When no recent unpaired agent start is available, the monitor can also
show native Codex activity from the local SQLite databases using the
`sqlite3` CLI. It matches both parent and child directories to the project
and known worktrees. A shared database can include multiple accounts.
Recent tool activity or receipt within 90 seconds is an estimate. Sending
a result does not prove release. Unsupported schemas degrade to unknown
or hook-only output. The monitor reads agent names, timestamps and event
metadata locally and does not display message bodies.

Agent and shell rows show start and end times in KST, including the date
for earlier days. The monitor checks the project hook directory every half
second alongside its regular refresh. A start alone suggests activity for
90 seconds, then the end remains unknown. Shell times cover tool calls,
which can return before a background process exits. Agent times cover a
response or, for SQLite observations, thread creation and result delivery.
Missing times, including unavailable Orca terminal timestamps, stay unknown.

### Codex Autopilot

[Install the Codex hooks](docs/HOOKS.md#codex-autopilot) once. Autopilot then starts by default for one linked, actionable Work on a main session’s first direct `anamnesis work` command. Use `anamnesis autopilot status` or `anamnesis autopilot off`. A local checkpoint measures token throughput without polling the model. Automatic follow-up messages after a turn ends still require a separate Orca coordinator.

### Claude Code checkpoint input budget

At a due check, Anamnesis estimates the latest lead request size by adding
uncached input, cache reads and cache creation. It also sums observed inputs
in the current minute and 59 preceding minutes. At 200,000 tokens on the latest
request or 10,000,000 across those minutes, the hook replaces the regular
check with a handoff warning and allows Stop without forcing another turn.
These are local heuristics, not subscription quotas. A later check can resume
normal behavior when both metrics fall below the thresholds.

The guard only controls checkpoint-generated continuations. It cannot cancel
an existing timer, compact the client, stop other agents or limit normal turns.
Missing timestamps, partial reads and pre-upgrade cursors may undercount.
Use `anamnesis checkpoint stats --session <id>` for a fresh read. Set
`stop_continue: false` and `wake_timer: false` to avoid automatic checkpoint
wake-ups even when usage data is missing.

Reproduce with `npm run benchmark:checkpoint` (builds the CLI, then runs
`benchmark checkpoint` with 3 rounds of 20 runs). Rebuild only the charts from
the checked-in JSON with
`npx tsx cli/src/index.ts benchmark checkpoint --charts-from docs/benchmark-evidence/checkpoint/checkpoint.json`.
[Checkpoint evidence](docs/benchmark-evidence/checkpoint/checkpoint.md) ·
[Raw JSON](docs/benchmark-evidence/checkpoint/checkpoint.json)

#### Report evidence check (1.28.5)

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
[Example: write check items that a tool can count](docs/HOOKS.md#example-write-check-items-that-a-tool-can-count).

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

## Claude Code model benchmarks

The Work continuity and retrieval batching benchmarks were run again in Claude
Code 2.1.337 with `claude-haiku-5-5`, `claude-sonnet-5-5`, and
`claude-opus-5-5` (2026-12-08). Each result compares two conditions with the
same model. These numbers show the effect of anamnesis inside the Claude Code
harness; they do not rank Claude against GPT models, and absolute tokens are
not comparable across models. Changes are geometric means of paired
total-token ratios with 95% bootstrap intervals; cost is Claude Code's
list-price estimate.

![Claude Code Work continuity A/B: Work reduced total tokens in every model and scenario](docs/benchmark-evidence/claude-models/work-agent-ab-claude.svg)

| Work continuity A/B | Pairs | Total tokens | Cost | Status recall (off → on) |
| --- | ---: | ---: | ---: | ---: |
| `claude-sonnet-5-5` (strict) | 60 | **−44.1%** [−47.1, −41.2] | **−40.7%** | 73.3% → 100% |
| `claude-haiku-5-5` (directional) | 24 | −48.6% [−51.7, −45.4] | −53.7% | 62.9% → 100% |
| `claude-opus-5-5` (directional) | 24 | −46.2% [−49.7, −42.4] | −39.6% | 73.3% → 100% |

The Sonnet strict contract and the Haiku and Opus contracts passed. Work kept
100% completion, gate, requirement, and summary recall, as in the Codex
results. Sonnet perfect-handoff was small (−14.2%), because Sonnet often
finished that scenario in the minimum turns without Work.

![Claude Code retrieval batching: only missing/stale evidence improved for Sonnet and Opus](docs/benchmark-evidence/claude-models/retrieval-batching-claude.svg)

| Retrieval batching (1.24.3 → candidate) | Pairs | Total tokens | Cost | Missing / stale evidence |
| --- | ---: | ---: | ---: | ---: |
| `claude-haiku-5-5` | 24 | −3.1% [−9.4, +3.8] | −1.9% | +4.7% (no conclusion) |
| `claude-sonnet-5-5` | 40 | −1.7% [−5.2, +1.7] | +1.0% | **−19.2%** (10/10 pairs) |
| `claude-opus-5-5` | 24 | −2.9% [−6.6, +0.9] | +0.4% | **−18.8%** (6/6 pairs) |

All runs answered correctly. With Sonnet and Opus, the candidate policy
reduced tokens only for missing/stale evidence, with fewer tool rounds (mean
turns 6.7 → 5.1 and 6.7 → 5.0). Their known-source edits did not improve: the
1.24.3 baseline already batched reads in one Bash call, and some candidate runs
read files one by one. The Codex known-edit gain (−27.8%) did not carry over to
these two models. Other Sonnet and Opus scenarios were flat or slightly higher
(up to +4%). Haiku varied too much to conclude.

Claude models were not measured with the parallel-agent benchmark.
Instruction-efficiency was not measured either, because `claude -p` has no
compaction control.

[Claude results, harness settings, and limitations](docs/benchmark-evidence/claude-models/README.md) ·
[Summary JSON](docs/benchmark-evidence/claude-models/summary.json) ·
[Rebuild charts without model calls](docs/benchmark-evidence/claude-models/render-charts.py)

## Quickstart

Install the scoped package (`anamnesis` without the scope is an unrelated npm
package):

```bash
npm install -g @mcprotein/anamnesis
```

Preview first-time setup in a project:

```bash
cd /path/to/your/project
anamnesis init --dry-run
```

Install the managed project context and native agent adapters:

```bash
anamnesis init --tools all --allow-exec-adapters
anamnesis status
```

Native hooks, commands, skills, and Cursor rules are written only when
`--allow-exec-adapters` is explicit. Content-only setup remains the default.

In a shared repository, keep the team's `AGENTS.md` and `CLAUDE.md` unchanged
and put the managed regions in personal files instead:

```bash
anamnesis init --agents-md-path .anamnesis/AGENTS.md --claude-md-path CLAUDE.local.md
printf '%s\n' Agentfile .anamnesis/ CLAUDE.local.md >> .git/info/exclude
anamnesis apply --dry-run
```

`apply`, `status`, and `doctor` read the same paths from
`settings.agents_md_path` and `settings.claude_md_path` in the Agentfile.
In this personal path mode, `init` also sets `settings.ontology_file` to
`.anamnesis/system_graph.yaml`, so the project ontology draft stays out of the
shared root. An Agentfile written by an earlier release keeps
`system_graph.yaml`; `doctor` reports a `system-graph-location` warning and
names the file to move.

`--allow-exec-adapters` still gates hooks, commands, and skills in personal
path mode. With the flag, anamnesis writes them under `.claude/` only where git
does not track the path and git ignores it, and it registers hooks in Claude
Code's personal `.claude/settings.local.json` instead of the shared
`.claude/settings.json`. To allow this, add `.claude/` to `.git/info/exclude`:

```bash
printf '%s\n' .claude/ >> .git/info/exclude
anamnesis apply --allow-exec-adapters
```

anamnesis does not change `.gitignore`, `.claude/settings.json`, or any file
that git tracks. It records the hook entries it adds to
`.claude/settings.local.json` in `.anamnesis/claude-settings-local.json` and
later removes only those exact entries. A hook that `.claude/settings.json`
already registers is not added again. Organization policies such as
`allowManagedHooksOnly` or `disableAllHooks` can still block these hooks.
In personal path mode, anamnesis does not register Codex native hooks, because
`.codex/hooks.json` and `.codex/config.toml` are shared project files. `apply`
and `doctor` show a warning when the Codex tool is on.

Codex reads only `AGENTS.md`, so a different `agents_md_path` is
rejected when `tools` includes `codex`. If you change a path later, `apply`
writes the regions to the new file, leaves the old blocks in place, and prints
which blocks to delete by hand (for an old file directly in the project root or
directly in `.anamnesis/`).

Successful initialization registers the project in a private user-level index.
Preview every registered project, or upgrade the CLI and apply only safe plans:

```bash
anamnesis projects plan
anamnesis upgrade --apply
```

Moved, replaced, conflicting, or user-modified projects are skipped and
reported independently. Project-local Agentfiles and manifests remain
authoritative; the global index is only a discovery and trust-preference layer.

New installs materialize an active Work profile: adaptive continuity
briefings, advisory independent review, automatic delegation assessment, and
bounded repository-side prompt-capture policy. Existing projects retain their
current behavior; explicit opt-out and trust-boundary details are in the
[user guide](docs/USER-GUIDE.md#active-work-defaults-and-opt-out).

Running `anamnesis` prints the short first-run guide. Use `anamnesis --help` for
grouped help and `anamnesis --help --all` for the complete command reference.
Daily human output is compact and verdict-first; add `--verbose` to supported
lifecycle, health, hooks, and Work commands for full diagnostic provenance.
Structured `--json` output remains unchanged for automation.

## What it manages

```text
your-project/
├── Agentfile                         # fragments, tools, and policy
├── AGENTS.md                         # canonical managed context + your prose
├── CLAUDE.md                         # Claude Code entrypoint
├── .anamnesis/
│   ├── manifest.json                 # drift and ownership evidence
│   ├── ontology/                     # static, bootstrap, and enriched context
│   ├── handoff/                      # active and archived handoffs
│   └── work-units/                   # typed Work ledgers and projections
├── .claude/                          # Claude Code adapters
├── .codex/                           # Codex hooks, config, and skills
└── .cursor/rules/                    # Cursor rules
```

Managed `AGENTS.md` sections use `<!-- anamnesis:region ... -->` anchors.
Content outside those anchors remains yours. anamnesis is a context lifecycle
manager, not an application scaffolder; it does not generate project source code.

## Core workflow

```bash
anamnesis init --dry-run              # preview first installation
anamnesis apply --dry-run             # preview managed updates
anamnesis apply                       # apply reviewed updates
anamnesis status                      # inspect drift and continuity state
anamnesis doctor                      # run integrity diagnostics
anamnesis context query "<terms>"     # retrieve exact source pointers
anamnesis context audit-instructions # inspect instruction size, ownership and duplicates
anamnesis context resume              # render a compact resume bundle
anamnesis work status --work <id>     # refold authoritative Work state
```

The [user guide](docs/USER-GUIDE.md) covers setup choices, lifecycle commands,
generation boundaries, fragments, capability mapping, and building from source.

## Safety model

- Executable agent surfaces require `--allow-exec-adapters`.
- `apply --dry-run` previews managed writes.
- User-modified or untracked files are not silently overwritten.
- Backups are created before managed files are changed.
- Work mutations use typed append-only evidence, expected-head checks, and
  fail-closed review/delegation policy boundaries.

See [DESIGN.md](docs/DESIGN.md) and [WORK-UNIT-DESIGN.md](docs/WORK-UNIT-DESIGN.md)
for the detailed trust and execution model.

## Documentation

- [Documentation map](docs/README.md) — current guides, proposals and historical records

- [User guide](docs/USER-GUIDE.md) — setup, lifecycle, fragments, capabilities
- [Work design](docs/WORK-UNIT-DESIGN.md) — requirements, evidence, policy, briefings
- [Agent switching guide](docs/AGENT-SWITCHING-GUIDE.md) — move between supported agents
- [Benchmarks](docs/BENCHMARKS.md) — evidence index and deterministic suites
- [Work A/B evidence](docs/benchmark-evidence/work-agent-ab/README.md) — scenario results and limitations
- [Terra Work A/B diagnostic](docs/benchmark-evidence/work-agent-ab/terra-3pair/README.md) — three-pair cross-model evidence
- [Sol Work A/B diagnostic](docs/benchmark-evidence/work-agent-ab/sol-3pair/README.md) — three-pair cross-model evidence
- [Parallel-agent Luna benchmark](docs/benchmark-evidence/work-parallel-agent-ab/README.md) — held-out accuracy, cost, and latency gates
- [Claude Code model benchmarks](docs/benchmark-evidence/claude-models/README.md) — Work A/B and retrieval batching on Haiku, Sonnet, and Opus 5.5
- [Roadmap](docs/ROADMAP.md) — shipped and deferred work
- [Contributing](CONTRIBUTING.md) — fragments and project development
- [Changelog](CHANGELOG.md) — release history

## License

MIT — see [LICENSE](LICENSE).
