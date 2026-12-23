# Benchmark Evidence

This directory contains public-safe benchmark data, reports, and
visualizations. The top-level README links here instead of embedding every
generated chart. For a comparison by model, start with
[results by model](../BENCHMARKS.md#results-by-model).

## Model measurements

These runs call a model. Each result holds only for the model, version and
settings in its report. `gpt-6.3-astra` has no token benchmark here.

| Measurement | Models | Report |
|---|---|---|
| Work off and on | `claude-opus-5-6`, `claude-sonnet-5-6` | [`claude-5-6`](claude-5-6/README.md) |
| Work off and on, retrieval batching | `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5` | [`claude-models`](claude-models/README.md) |
| Work off and on | `gpt-5.6-luna`, `gpt-5.6-terra`, `gpt-5.6-sol` | [`work-agent-ab`](work-agent-ab/README.md) |
| Parallel agents with Work | `gpt-5.6-luna` | [`work-parallel-agent-ab`](work-parallel-agent-ab/README.md) |
| Retrieval batching, shipped in 1.24.4 | `gpt-6-astra` | [`retrieval-batching-candidate`](retrieval-batching-candidate/README.md) |
| Retrieval policy, 1.24.2 and 1.24.3 | `gpt-6-astra` | [`retrieval-policy-v1.24.3`](retrieval-policy-v1.24.3/README.md) |
| Instruction efficiency | `gpt-6-astra` | [`astra-loop-2026-09-07`](instruction-efficiency/astra-loop-2026-09-07/README.md), [earlier static study](instruction-efficiency/README.md) |
| Skill selection | `gpt-6.3-astra` | [`codex-skill-selection`](codex-skill-selection/README.md) |
| Codex continuity, 1.23.5 | `gpt-6-astra` | [`codex-continuity-v1.23.5`](codex-continuity-v1.23.5/README.md) |
| Checkpoint report evidence check, 1.28.5 | `claude-opus-5-5` | [`checkpoint`](checkpoint/README.md#report-evidence-check-1285) |

## Generated and deterministic suites

| Suite | Purpose | Report | Visualizations |
|---|---|---|---|
| Session context | Compare full SessionStart injection with compact source-pointer mode. | [`session-context/session-context.md`](session-context/session-context.md), [`session-context/digest-line-limit.md`](session-context/digest-line-limit.md) | [`token-by-mode.svg`](session-context/token-by-mode.svg), [`payload-composition.svg`](session-context/payload-composition.svg), [`fixture-growth.svg`](session-context/fixture-growth.svg), [`cap-success-summary.svg`](session-context/cap-success-summary.svg) |
| Retrieval source pointers | Measure unfiltered `context query` ranking across mixed document, ontology, handoff, task-harness, agent-rule, and diagnostic pointers. | [`retrieval-source-pointers/retrieval-source-pointers.md`](retrieval-source-pointers/retrieval-source-pointers.md) | [`retrieval-hit-rates.svg`](retrieval-source-pointers/retrieval-hit-rates.svg), [`retrieval-ranks.svg`](retrieval-source-pointers/retrieval-ranks.svg), [`retrieval-strata.svg`](retrieval-source-pointers/retrieval-strata.svg) |
| Subagent injection | Measure separate-process context injection and same-session prompt-contract acceptance. | [`subagent-injection/subagent-injection.md`](subagent-injection/subagent-injection.md) | [`subagent-injection-counts.svg`](subagent-injection/subagent-injection-counts.svg), [`subagent-injection-rates.svg`](subagent-injection/subagent-injection-rates.svg) |
| Checkpoint | Time the checkpoint hooks and the git progress fingerprint, and simulate day and night wake and held-Stop counts with a simulated clock. | [`checkpoint/README.md`](checkpoint/README.md), [`checkpoint/checkpoint.md`](checkpoint/checkpoint.md) | [`checkpoint-hook-cost.svg`](checkpoint/checkpoint-hook-cost.svg), [`checkpoint-scenario-timeline.svg`](checkpoint/checkpoint-scenario-timeline.svg) |
| Work continuity | Check deterministic Work recovery and retention. | [`work-continuity/work-continuity.md`](work-continuity/work-continuity.md) | |
| Work lock recovery | Follow up on lock recovery in 1.23.6. | [`work-lock-recovery-v1.23.6/README.md`](work-lock-recovery-v1.23.6/README.md) | |
| Monitor | Time the Codex part of one monitor refresh, with and without running jobs. | [`monitor-cross-agent/README.md`](monitor-cross-agent/README.md) | |
| Upgrade | Exercise sanitized existing-project upgrade fixtures and guided choice execution. | [`upgrade/upgrade-benchmark.md`](upgrade/upgrade-benchmark.md) | [`upgrade-pass-rate.svg`](upgrade/upgrade-pass-rate.svg), [`upgrade-duration.svg`](upgrade/upgrade-duration.svg) |
| Agent task | Store model-dependent retrieval and behavior diagnostics separately from deterministic README claims. | [`agent-task/series.md`](agent-task/series.md) | [`series-token-delta.svg`](agent-task/series-token-delta.svg), [`series-quality-summary.svg`](agent-task/series-quality-summary.svg), [`series-source-citation-delta.svg`](agent-task/series-source-citation-delta.svg) |

Machine-readable files:

- [`public-shapes.jsonl`](public-shapes.jsonl)
- [`session-context/session-context.json`](session-context/session-context.json)
- [`retrieval-source-pointers/retrieval-source-pointers.json`](retrieval-source-pointers/retrieval-source-pointers.json)
- [`subagent-injection/subagent-injection.json`](subagent-injection/subagent-injection.json)
- [`checkpoint/checkpoint.json`](checkpoint/checkpoint.json)
- [`monitor-cross-agent/results.json`](monitor-cross-agent/results.json)
- [`upgrade/upgrade-benchmark.json`](upgrade/upgrade-benchmark.json)
- [`agent-task/series.json`](agent-task/series.json)

Maintenance rule: generated benchmark artifacts stay in this directory or a
suite-specific child directory. Public README sections should summarize the
current headline numbers and link back here for raw reports and SVGs.
