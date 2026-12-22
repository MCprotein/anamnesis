# README Claims

Status: maintained evidence-backed README claim ledger, introduced for v1.0.

README claims should stay traceable to deterministic tests, dogfood records,
switching fixtures, or public-safe benchmark reports. This file records the
allowed claim surface and the evidence boundaries that still apply.
Numeric entries below describe recorded snapshots, not a fresh run against the
current checkout; use the linked report dates and suite versions.

The generated evidence region in
[`docs/BENCHMARK-GALLERY.md`](BENCHMARK-GALLERY.md) is refreshed by
`anamnesis benchmark gallery --write` and checked by
`anamnesis benchmark gallery --validate`. If the generated region lacks a
matching claim candidate or emits a release warning, keep README wording at
the narrower manually evidenced boundary.

Model-dependent runs recorded through
[`docs/AGENT-TASK-BENCHMARKS.md`](AGENT-TASK-BENCHMARKS.md) can support only
controlled-task claims. They must not be used as deterministic context-quality
or broad model-intelligence claims.

## Current README Claims

The README states the first group itself. It links to the deterministic suites
in the other rows and does not repeat their numbers.

| README claim | Evidence | Boundary |
|---|---|---|
| Work reduced total tokens in short handoffs: `claude-opus-5-6` −43.1%, `claude-sonnet-5-6` −40.4%, `gpt-5.6-luna` −50.3% | `docs/benchmark-evidence/claude-5-6/`, `docs/benchmark-evidence/work-agent-ab/` | Sanitized short handoffs; no comparison between models; savings in daily use not measured; no reliable saving for Claude 5.6 delegation and review |
| `gpt-6.3-astra` has no token benchmark | `docs/benchmark-evidence/claude-5-6/` | Only instruction loading and skill selection were checked; do not carry over GPT-6 Astra or GPT-5.6 numbers |
| anamnesis installs always-loaded project context, ontology, handoff instructions, and adapter surfaces | `README.md` quickstart, `docs/DOGFOOD.md`, `npm run release:check` | Supported for built-in/local fragments only |
| The same Agentfile and fragments render to Claude Code, Codex, and Cursor | `docs/ADAPTER-PARITY.md`, `docs/SWITCHING-SCENARIOS.md`, adapter tests, `docs/DOGFOOD.md` | User-facing continuity parity, not identical native UI |
| A fresh agent can continue without a bespoke "read these files first" prompt | `docs/AGENT-SWITCHING-GUIDE.md`, `docs/SWITCHING-SCENARIOS.md`, `cli/src/adapters/switching.test.ts` | Requires installed surfaces and current handoff/ontology state |
| Stack-specific concerns are detected from project files | `rulebook.md`, `fragments/README.md`, rulebook tests | Limited to bundled trigger rules and local/project files |
| User-authored files are preserved | `docs/DOGFOOD.md`, `docs/REPAIR.md`, update/applier tests | Managed regions can update; user-modified files are surfaced and skipped |
| Layer A ontology is deterministic and Layer B enrichment is agent-authored | `docs/ONTOLOGY-BOOTSTRAP.md`, `docs/BENCHMARKS.md`, `docs/DESIGN.md` | Do not claim fully automatic deep ontology for every framework |
| Sanitized Next.js adoption evidence improved 3 scorecard dimensions with 0 regressions | `docs/BENCHMARKS.md`, `docs/BENCHMARK-GALLERY.md`, `docs/benchmark-evidence/public-shapes.jsonl` | One public-safe frontend adoption path, not ecosystem-wide proof |
| Fresh public frontend and backend/infra snapshots keep continuity at `6/6` with 0 doctor errors | `docs/BENCHMARKS.md`, `docs/BENCHMARK-GALLERY.md`, `docs/benchmark-evidence/public-shapes.jsonl` | Layer B enrichment remains missing in fresh-install evidence |
| Self-dogfood keeps cross-agent continuity at `6/6` | `docs/BENCHMARK-GALLERY.md`, `docs/DOGFOOD.md`, `npm run dogfood:check` | Self-repo has base fragment only, so Layer A/B targets are intentionally partial |
| Subagent context benchmark currently records separate-process startup `20/20` injected and same-session prompt-contract `20/20` accepted | `docs/benchmark-evidence/subagent-injection/`, `.anamnesis/evidence/events.jsonl`, `cli/src/commands/benchmark_subagent_injection.test.ts` | Deterministic self-repo evidence; prompt-contract acceptance is not automatic SessionStart injection |
| Checkpoint hooks skip the CLI when checkpoint is off, not due, or the last paragraph asks a question; simulated wakes stop after `max_idle_wakes` without progress and after `checkpoint pause` | `docs/benchmark-evidence/checkpoint/`, `cli/src/commands/benchmark_checkpoint.test.ts`, `cli/src/commands/benchmark_checkpoint_scenarios.test.ts` | Hook times from one machine, compared only with each other; the simulated lead follows every checkpoint text; real model compliance and wake-turn `prompt_id` are not measured; wakes have no limit while progress continues; token figures multiply a median from one private session and are the price of continuing without a human, not savings |
| Retrieval source-pointer benchmark currently records `doc-page`, `doc-heading`, and `doc-ontology-ref` top-1 `6/6`, top-3 `6/6`, and MRR `1.000` | `docs/benchmark-evidence/retrieval-source-pointers/`, `cli/src/commands/benchmark_retrieval.test.ts` | Deterministic pointer-ranking fixture, not proof that a model actually read the returned files |

## Allowed README Wording

The current README may claim:

- anamnesis is an AI coding agent config lifecycle manager;
- it installs and refreshes project memory, ontology, handoff, and adapter
  surfaces;
- Claude Code, Codex, and Cursor have tested user-facing continuity parity;
- Layer A ontology is deterministic and Layer B semantic enrichment is
  agent-authored;
- current public-safe evidence includes frontend, backend/infra, Python/uv,
  before/after adoption, and self-dogfood continuity;
- subagent context evidence may report raw injection counts only when the
  lane is startup-hook or launcher-wrapper enforced;
- retrieval source-pointer evidence may report deterministic ranking metrics,
  but must not imply model source-read behavior without task benchmark records;
- broader framework and ecosystem claims need more public-safe benchmark
  shapes.

## Disallowed README Wording

Do not claim:

- "works for every framework";
- "100% native UX across all agents";
- "all ontology is fully automatic";
- "public remote fragment registry shipped";
- "remote signed fragments supported";
- "benchmark-proven across the ecosystem";
- "agent/model benchmark-proven" from a single task run;
- "same-session native subagents automatically receive SessionStart context"
  without direct benchmark evidence;
- "agents always read the correct source file" from retrieval ranking evidence
  alone;
- "no user review needed for generated context."

## Update Rule

When README claims change:

1. Add or update the evidence in `docs/BENCHMARKS.md`,
   `docs/BENCHMARK-GALLERY.md`, `docs/DOGFOOD.md`,
   `docs/SWITCHING-SCENARIOS.md`, or tests.
2. Update this ledger in the same commit as the README claim.
3. Keep the claim narrower than the evidence.
4. Record unsupported future claims under collection targets, not README.
