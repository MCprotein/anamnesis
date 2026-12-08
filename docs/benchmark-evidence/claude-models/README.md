# Claude Code model benchmarks

Measured on 2026-12-08 with Claude Code 2.1.337 and three models:
`claude-haiku-5-5`, `claude-sonnet-5-5`, and `claude-opus-5-5`.
The plan, the pair counts, and the decision rules were fixed before the
measurement in [the plan](../../plans/claude-model-benchmarks.md). Two rules
changed after the measurement: the retrieval scenario statistic (see
[Decision rule](#decision-rule)) and the cold-run rule (see
[Cache and order checks](#cache-and-order-checks)). Both old and new values are
published.

These results show what anamnesis changes **inside the Claude Code harness**.
They are not a comparison of Claude and GPT models. Each result compares two
conditions with the same model. Do not compare absolute tokens across Claude
models or with Codex: thinking is counted in output, and it differs by model.

## Harness

| Item | Work continuity A/B | Retrieval batching |
| --- | --- | --- |
| Command | `anamnesis benchmark work-agent-ab --agent=claude` | `scripts/benchmarks/retrieval_batching_agent.py` + `anamnesis benchmark agent-exec --agent=claude` |
| Tools (`--tools` and `--allowedTools`) | `Bash,Read,Glob,Grep` | `Bash,Read,Glob,Grep,Edit,Write` |
| Effort | not set (Codex runs did not set it) | `high` |
| Instructions | fixture `CONTEXT.md` and `.anamnesis/` | `AGENTS.md` policy, plus `CLAUDE.md` with `@AGENTS.md` |
| Final answer | JSON schema through `StructuredOutput` (one extra round) | same |
| Isolation | `--setting-sources project`, `--strict-mcp-config`, `--no-session-persistence`, `--disable-slash-commands`, `dontAsk`, environment allowlist | same; `ANAMNESIS_HOME` and `ANAMNESIS_STATE_HOME` are temporary |
| Retrieval engine | built CLI of this repository | anamnesis 1.24.3, fixed |
| Order | alternating per scenario and repetition, sequential | odd pairs baseline first, even pairs candidate first, sequential |
| Warmup | one discarded call per model | one discarded call per model |

Notes:

- Claude Code has no OS sandbox. The Bash tool can write files, so the Work A/B
  tool set is not the same as the Codex `read-only` sandbox.
- Claude Code wraps the project `CLAUDE.md` in its own "OVERRIDE" text. Edit
  requires a Read of the same file first.
- Managed (policy) settings are read even with `--setting-sources project`.
- Every call loaded the four plugins that ship inside the Claude Code 2.1.337
  binary (`cc-plugin-agents-md`, `cc-plugin-privacy`,
  `cc-plugin-plugin-authoring`, `cc-plugin-verbs`; recorded in each `init`).
  No user plugin was loaded. Both conditions had the same plugins. Their effect
  on `AGENTS.md` handling was not measured.
- No `CLAUDE_CODE_OAUTH_TOKEN` was set. The runs used the existing Claude Code
  login, one call at a time. After the runs, the user history, file history, and
  `.claude.json` had no fixture entries.
- Seeds and temperature are not controlled.

## Decision rule

- Primary metric: total tokens (`input + output`, cache reads and cache writes
  included), as a paired log ratio inside one model.
- Pooled result: mean of the paired log ratios (a geometric mean), with a
  stratified bootstrap 95% interval (10,000 resamples) and a sign-flip
  permutation p.
- Scenario result: geometric mean of the paired ratios, with an exact
  sign-flip permutation p. With 4 pairs, p cannot be below 0.125. With 6 pairs,
  p cannot be below 0.031.
- Change after the measurement: the plan fixed the paired median for
  retrieval batching. Some scenarios split into two groups of pairs, and then
  the median represents no group. The geometric mean is now the main value, and
  the median is shown next to it. `summary.json` has both.
- Cost (Claude Code's list-price estimate, not a bill) is the key secondary
  metric. A strong claim needs total and cost in the same direction.
- Failed runs are kept and not repeated. There were none.

## Work continuity A/B

![Claude Code Work continuity A/B by model and scenario](work-agent-ab-claude.svg)

| Model | Pairs | Total tokens | Cost | Status recall (off → on) | Claim |
| --- | ---: | ---: | ---: | ---: | --- |
| `claude-sonnet-5-5` | 10 × 6 scenarios, strict | **−44.1%** [−47.1, −41.2] | **−40.7%** [−43.6, −37.9] | 73.3% → 100% | strong; strict contract passed |
| `claude-haiku-5-5` | 4 × 6 scenarios | −48.6% [−51.7, −45.4] | −53.7% [−56.8, −50.4] | 62.9% → 100% | directional; contract passed |
| `claude-opus-5-5` | 4 × 6 scenarios | −46.2% [−49.7, −42.4] | −39.6% [−44.2, −35.2] | 73.3% → 100% | directional; contract passed |

- Work enabled kept 100% completion, gate, requirement, status, and summary
  recall in all three models, with no hallucinated or duplicate requirements.
- Correction turns are charged to the condition that needed them. Sonnet used
  150 calls for 120 planned, Haiku 70 for 48, and Opus 59 for 48. All extra
  calls were in the Work disabled condition.
- With Work enabled, every run used three turns. Without Work, runs used up to
  seven turns (Haiku, Opus) and up to nine turns with correction calls
  (Sonnet).
- Arithmetic means of total tokens per run (the method of the Codex README
  numbers) give −46.9% (Sonnet), −48.8% (Haiku), and −48.3% (Opus).
  The Codex Luna strict result was −50.3%. The direction is the same.
- Sonnet perfect-handoff is small (geometric mean −14.2%, median −0.2%).
  Without Work, 7 of 10 Sonnet runs already finished in the minimum three
  turns. The other 3 needed extra rounds or a correction (−34% to −50%).
  The Work benefit depends on how often the model would otherwise explore or
  need a correction. Haiku used about seven turns without Work in five of six
  scenarios, and its pairs there were about −50%. In the 100-requirement
  scenario, two Haiku runs used three turns and the scenario was −35.9%.

| Scenario | Haiku | Sonnet | Opus |
| --- | ---: | ---: | ---: |
| Perfect handoff | −50.4% (4/4) | −14.2% (8/10) | −24.1% (3/4) |
| Bounded loss | −48.7% (4/4) | −59.8% (10/10) | −59.0% (4/4) |
| Stale conflict | −51.5% (4/4) | −62.1% (10/10) | −60.7% (4/4) |
| Multi-session handoff | −52.3% (4/4) | −49.5% (10/10) | −51.2% (4/4) |
| Delegation review | −51.4% (4/4) | −34.1% (10/10) | −26.9% (3/4) |
| 100 requirements | −35.9% (4/4) | −29.9% (10/10) | −44.2% (4/4) |

Values are geometric means of paired total-token ratios. The numbers in
parentheses are pairs with fewer tokens when Work was enabled.

## Retrieval batching

![Claude Code retrieval batching by model and scenario](retrieval-batching-claude.svg)

| Model | Pairs | Total tokens | Cost | Task correct (1.24.3 / candidate) | Source observed | Claim |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `claude-haiku-5-5` | 6 × 4 | −3.1% [−9.4, +3.8] | −1.9% [−5.5, +1.7] | 24/24 / 24/24 | 23/24 / 24/24 | no conclusion |
| `claude-sonnet-5-5` | 10 × 4 | −1.7% [−5.2, +1.7] | +1.0% [−2.0, +4.1] | 40/40 / 40/40 | 40/40 / 40/40 | no overall change |
| `claude-opus-5-5` | 6 × 4 | −2.9% [−6.6, +0.9] | +0.4% [−2.0, +2.8] | 24/24 / 24/24 | 24/24 / 24/24 | no overall change |

| Scenario | Haiku | Sonnet | Opus |
| --- | ---: | ---: | ---: |
| Known-source read | −2.6% / +2.0% (1/6) | −1.3% / +2.8% (1/10) | +2.8% / +3.1% (0/6) |
| Known-source edit | −18.2% / −17.8% (5/6) | +12.3% / +3.4% (2/10) | +4.8% / +0.5% (3/6) |
| Missing / stale evidence | +4.7% / +1.8% (2/6) | **−19.2% / −18.9% (10/10)** | **−18.8% / −18.9% (6/6)** |
| Missing-path recovery | +5.7% / +8.9% (2/6) | +4.1% / +1.9% (4/10) | +1.5% / +1.4% (0/6) |

Values are geometric mean / median of the paired total-token ratios. The
numbers in parentheses are pairs with fewer tokens for the candidate.

- In Claude Code, the candidate policy reduced tokens only for missing/stale
  evidence: Sonnet −19.2% (10/10 pairs, p = 0.002, cost −9.6%) and Opus −18.8%
  (6/6 pairs, p = 0.031, cost −9.6%). The candidate ran the query first and read
  the source in one Bash call. Mean turns fell from 6.7 to 5.1 (Sonnet) and
  from 6.7 to 5.0 (Opus). Source observation stayed at 100%.
- Known-source edits did not improve with Sonnet or Opus. The 1.24.3 baseline
  already read several files in one Bash call. In 4 of 10 Sonnet pairs, the
  candidate read the files one by one with Read and used more rounds. Three of
  those pairs were +39% to +43%. The Sonnet increase is significant
  (p = 0.0098), but it comes from those pairs; the other pairs were −1% to +5%.
  The cause of the Read choice is not proven.
- Small increases: Opus known-source read (+2.8%) and missing-path recovery
  (+1.5%) were higher in all 6 pairs (p = 0.031 each). Sonnet known-source read
  was higher in 9 of 10 pairs (+1.6% to +4.3%); one pair was −31.9%, so its
  geometric mean is −1.3%. Sonnet missing-path recovery was +4.1% (4/10 lower).
  A possible cause is the longer candidate policy text, which is sent on every
  turn. This was not checked.
- Haiku results vary too much between runs to conclude. Its tool order changed
  from run to run (one missing-evidence pair was +54%). The 1.24.3 baseline missed
  the source once (23/24). Haiku called `anamnesis context query` once in the
  baseline and five times in the candidate.
- Codex (GPT-6 Astra, arithmetic means; see the
  [Codex results](../retrieval-batching-candidate/README.md)) had −27.8% for
  known-source edits and −36.4% for missing/stale evidence. In Claude Code, only
  the missing/stale evidence direction carried over, for Sonnet and Opus. The
  known-source edit gain did not. This shows a difference in how the two
  harnesses batch reads; it is not a model ranking.

## Cache and order checks

- Every run used Claude Code 2.1.337. Every cache write was a 1-hour write.
- Planned cold rule: a run is cold when its cache write is above twice the
  model median. Flagged runs: Work A/B Haiku 4/48, Sonnet 37/120, Opus 15/48;
  retrieval 0 for all models. This rule sums cache writes over all calls of a
  run. So it flagged correction calls and the large scenario, not cache misses.
- Rule added after the measurement: a run is cold when the cache read of its
  first `claude -p` call is below half of the model median. Flagged runs: one
  Sonnet retrieval run of 80; none in Work A/B. This value is the sum over all
  API requests of that call (one call is a whole retrieval run). A miss on one
  request can stay above the limit, so this is weak evidence that no cache
  missed.
- Every run had a first-call cache read of at least 12.7K tokens.
- Sensitivity: total tokens without the cache-write part give −43.4% (Sonnet
  Work A/B), −47.0% (Haiku), and −46.4% (Opus). The direction does not change.
- The largest summed input of one Haiku call was 93,403 tokens. No Haiku
  request crossed the 100K long-context price limit.

## Cost

| Phase | Estimate | Actual | Tokens |
| --- | ---: | ---: | ---: |
| Work A/B Sonnet (strict) | $2.90 | $4.08 | 2.92M |
| Work A/B Haiku | $0.08 | $0.12 | 1.36M |
| Work A/B Opus | $2.30 | $3.20 | 1.19M |
| Retrieval Haiku | $0.13 | $0.13 | 3.10M |
| Retrieval Sonnet | $3.00 | $2.78 | 3.67M |
| Retrieval Opus | $3.50 | $3.41 | 2.22M |
| **Total** | **$11.91** | **$13.74** | **14.47M** |

Warmups are included in the actual values. The Work A/B estimate scaled Haiku
pilot values to Sonnet and Opus; the actual Work A/B cost was 1.4 times the
estimate. The cause was not analyzed.
The parallel-agent benchmark was not run on Claude models.

## Files

- `work-agent-ab/<model>/work-agent-ab.json` and `README.md`: output of
  `--write`, including per-call Claude usage in `agent_runs`. The generated
  README says "Codex invocations"; these are Claude Code calls.
- `retrieval/<model>/results.json`, `manifest.json`, `schema.json`: per-run
  results with the Claude summary. Raw streams are not published.
- `*/warmup.summary.json`: the discarded warmup calls.
- `ledger.jsonl`: cost and tokens per phase, written during the run.
- `summary.json`: written by `python3 analyze.py` from the files above.
- SVG charts: `uv run --with matplotlib python render-charts.py`.
  Neither script calls a model.

Local paths in the published JSON are replaced with `<repo>`, `<tmp>`, and
`<home>`.
