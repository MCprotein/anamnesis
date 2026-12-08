# Work agent A/B benchmark

- Generated: 2026-12-08T04:22:44.685Z
- Model: claude-sonnet-5-5
- Repetitions per scenario: 10
- Strict contract: enabled
- Planned initial Codex invocations: 120
- Actual invocations including oracle corrections: 150
- Equal-information scenarios: perfect-handoff, delegation-review, requirement-scale-100
- Resilience scenarios: bounded-loss, stale-conflict, multi-session-handoff
- Excluded model failures: 0
- Contract: PASS

| Metric | Disabled | Enabled | Delta |
| --- | ---: | ---: | ---: |
| Total tokens (average/run) | 31724.62 | 16841.73 | -46.91% |
| Elapsed ms (average/run) | 17890.48 | 9505.1 | -46.87% |
| Paired token delta | — | — | p50 -46.99%, p95 -0.08%, MAD 13.48% |
| Paired elapsed delta | — | — | p50 -48.94%, p95 -4.32%, MAD 19.91% |
| Completion correctness | 100% | 100% | 0pp |
| Gate correctness | 100% | 100% | — |
| Requirement recall | 100% | 100% | 0pp |
| Status recall | 73.33% | 100% | 26.67pp |
| Summary recall | 87.33% | 100% | — |
| Hallucinated requirements (average/run) | 0 | 0 | — |
| Duplicate requirement IDs (average/run) | 0 | 0 | — |
| Missed requirements (average/run) | 0 | 0 | 0 |
| Actual correction rounds (average/run) | 0.5 | 0 | -0.5 |
| Re-explained requirements (average/run) | 5.33 | 0 | — |

## Comparison classes

| Class | Token p50 (90% bootstrap CI) | Elapsed p50 (90% bootstrap CI) | Token wins |
| --- | ---: | ---: | ---: |
| equal_information | -33.85% (-34.12% to -13.49%) | -20.31% (-24.5% to -14.68%) | 28/30 |
| resilience | -59.09% (-60.53% to -58.95%) | -61.96% (-63.1% to -61.24%) | 30/30 |

## Scenario breakdown

| Scenario | Class | Token p50 (p95) | Elapsed p50 (p95) | Token wins | Disabled → enabled status accuracy | Disabled → enabled corrections/run |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| perfect-handoff | equal_information | -0.23% (0.29%) | -16.23% (-10.64%) | 8/10 | 100% → 100% | 0.1 → 0 |
| bounded-loss | resilience | -58.98% (-58.9%) | -62.2% (-59.36%) | 10/10 | 40% → 100% | 1 → 0 |
| stale-conflict | resilience | -60.56% (-60.47%) | -63.04% (-61.37%) | 10/10 | 0% → 100% | 1 → 0 |
| multi-session-handoff | resilience | -52% (-19.17%) | -59.36% (-17.46%) | 10/10 | 100% → 100% | 0.7 → 0 |
| delegation-review | equal_information | -34.17% (-33.89%) | -26.39% (-20.7%) | 10/10 | 100% → 100% | 0 → 0 |
| requirement-scale-100 | equal_information | -13.59% (-12.99%) | -6.18% (-0.16%) | 10/10 | 100% → 100% | 0.2 → 0 |

Every accepted answer contains each expected requirement exactly once with an exact ID, status, and summary; hallucinated or duplicate rows trigger deterministic correction. Each paired distribution also records min, max, MAD, and a deterministic 90% bootstrap interval in the JSON artifact. Model failures are scored, never excluded. Prompts, fixture bodies, model answers, and stderr are intentionally excluded from artifacts.
