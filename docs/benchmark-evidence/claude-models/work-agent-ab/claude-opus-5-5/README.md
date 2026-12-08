# Work agent A/B benchmark

- Generated: 2026-12-08T04:46:16.242Z
- Model: claude-opus-5-5
- Repetitions per scenario: 4
- Strict contract: disabled
- Planned initial Codex invocations: 48
- Actual invocations including oracle corrections: 59
- Equal-information scenarios: perfect-handoff, delegation-review, requirement-scale-100
- Resilience scenarios: bounded-loss, stale-conflict, multi-session-handoff
- Excluded model failures: 0
- Contract: PASS

| Metric | Disabled | Enabled | Delta |
| --- | ---: | ---: | ---: |
| Total tokens (average/run) | 32550.46 | 16833.33 | -48.29% |
| Elapsed ms (average/run) | 20499.31 | 12165.78 | -40.65% |
| Paired token delta | — | — | p50 -44.29%, p95 -0.02%, MAD 14.64% |
| Paired elapsed delta | — | — | p50 -31.55%, p95 -7.55%, MAD 23.96% |
| Completion correctness | 100% | 100% | 0pp |
| Gate correctness | 100% | 100% | — |
| Requirement recall | 100% | 100% | 0pp |
| Status recall | 73.33% | 100% | 26.67pp |
| Summary recall | 84.17% | 100% | — |
| Hallucinated requirements (average/run) | 0 | 0 | — |
| Duplicate requirement IDs (average/run) | 0 | 0 | — |
| Missed requirements (average/run) | 0 | 0 | 0 |
| Actual correction rounds (average/run) | 0.46 | 0 | -0.46 |
| Re-explained requirements (average/run) | 5.33 | 0 | — |

## Comparison classes

| Class | Token p50 (90% bootstrap CI) | Elapsed p50 (90% bootstrap CI) | Token wins |
| --- | ---: | ---: | ---: |
| equal_information | -34.25% (-44.13% to -34.13%) | -16.21% (-28.63% to -9.92%) | 11/12 |
| resilience | -59.83% (-60.73% to -58.97%) | -63.56% (-64.59% to -61.03%) | 12/12 |

## Scenario breakdown

| Scenario | Class | Token p50 (p95) | Elapsed p50 (p95) | Token wins | Disabled → enabled status accuracy | Disabled → enabled corrections/run |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| perfect-handoff | equal_information | -17.12% (-0.02%) | -22.99% (-14.76%) | 4/4 | 100% → 100% | 0.25 → 0 |
| bounded-loss | resilience | -58.97% (-58.9%) | -63.56% (-61.79%) | 4/4 | 40% → 100% | 1 → 0 |
| stale-conflict | resilience | -60.7% (-60.64%) | -66.61% (-64.77%) | 4/4 | 0% → 100% | 1 → 0 |
| multi-session-handoff | resilience | -49.79% (-37.34%) | -42.3% (-24.58%) | 4/4 | 100% → 100% | 0.5 → 0 |
| delegation-review | equal_information | -34.19% (-4.92%) | -28.78% (-13.35%) | 3/4 | 100% → 100% | 0 → 0 |
| requirement-scale-100 | equal_information | -44.18% (-44.09%) | -7.59% (-7.44%) | 4/4 | 100% → 100% | 0 → 0 |

Every accepted answer contains each expected requirement exactly once with an exact ID, status, and summary; hallucinated or duplicate rows trigger deterministic correction. Each paired distribution also records min, max, MAD, and a deterministic 90% bootstrap interval in the JSON artifact. Model failures are scored, never excluded. Prompts, fixture bodies, model answers, and stderr are intentionally excluded from artifacts.
