# Work agent A/B benchmark

- Generated: 2026-12-08T04:33:02.630Z
- Model: claude-haiku-5-5
- Repetitions per scenario: 4
- Strict contract: disabled
- Planned initial Codex invocations: 48
- Actual invocations including oracle corrections: 70
- Equal-information scenarios: perfect-handoff, delegation-review, requirement-scale-100
- Resilience scenarios: bounded-loss, stale-conflict, multi-session-handoff
- Excluded model failures: 0
- Contract: PASS

| Metric | Disabled | Enabled | Delta |
| --- | ---: | ---: | ---: |
| Total tokens (average/run) | 37197.83 | 19034.92 | -48.83% |
| Elapsed ms (average/run) | 16813.98 | 8518.89 | -49.33% |
| Paired token delta | — | — | p50 -50.99%, p95 -15.9%, MAD 1.12% |
| Paired elapsed delta | — | — | p50 -54.1%, p95 -2.86%, MAD 4.99% |
| Completion correctness | 100% | 100% | 0pp |
| Gate correctness | 100% | 100% | — |
| Requirement recall | 100% | 100% | 0pp |
| Status recall | 62.92% | 100% | 37.08pp |
| Summary recall | 12.5% | 100% | — |
| Hallucinated requirements (average/run) | 0 | 0 | — |
| Duplicate requirement IDs (average/run) | 0 | 0 | — |
| Missed requirements (average/run) | 0 | 0 | 0 |
| Actual correction rounds (average/run) | 0.92 | 0 | -0.92 |
| Re-explained requirements (average/run) | 20.83 | 0 | — |

## Comparison classes

| Class | Token p50 (90% bootstrap CI) | Elapsed p50 (90% bootstrap CI) | Token wins |
| --- | ---: | ---: | ---: |
| equal_information | -50.71% (-51.87% to -50.24%) | -53.82% (-58.83% to -48.17%) | 12/12 |
| resilience | -51.38% (-52.19% to -49.24%) | -56.53% (-59.35% to -53.62%) | 12/12 |

## Scenario breakdown

| Scenario | Class | Token p50 (p95) | Elapsed p50 (p95) | Token wins | Disabled → enabled status accuracy | Disabled → enabled corrections/run |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| perfect-handoff | equal_information | -50.4% (-50.05%) | -54.1% (-52.22%) | 4/4 | 100% → 100% | 1 → 0 |
| bounded-loss | resilience | -48.67% (-48.22%) | -52.79% (-45.56%) | 4/4 | 40% → 100% | 1 → 0 |
| stale-conflict | resilience | -51.38% (-50.98%) | -62.11% (-59.49%) | 4/4 | 37.5% → 100% | 1 → 0 |
| multi-session-handoff | resilience | -52.25% (-52.06%) | -55.2% (-53.63%) | 4/4 | 100% → 100% | 1 → 0 |
| delegation-review | equal_information | -51.68% (-50.51%) | -64.42% (-55.04%) | 4/4 | 0% → 100% | 1 → 0 |
| requirement-scale-100 | equal_information | -32.51% (-6.3%) | -21.31% (25.32%) | 4/4 | 100% → 100% | 0.5 → 0 |

Every accepted answer contains each expected requirement exactly once with an exact ID, status, and summary; hallucinated or duplicate rows trigger deterministic correction. Each paired distribution also records min, max, MAD, and a deterministic 90% bootstrap interval in the JSON artifact. Model failures are scored, never excluded. Prompts, fixture bodies, model answers, and stderr are intentionally excluded from artifacts.
