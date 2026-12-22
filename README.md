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

New installs turn on Work briefings, advisory review, delegation assessment and
bounded prompt capture. See
[defaults and opt-out](docs/USER-GUIDE.md#active-work-defaults-and-opt-out).

Two common variations:

- **Shared repository.** Keep the team's `AGENTS.md` and `CLAUDE.md` unchanged and
  [put the managed regions in personal files](docs/USER-GUIDE.md#personal-files-in-a-shared-repository).
- **Personal rules.** Keep your own instructions outside the checkout and
  [sync them to Claude Code and Codex](docs/USER-GUIDE.md#personal-instructions).

## Daily use

```bash
anamnesis status                      # inspect drift and continuity state
anamnesis doctor                      # run integrity diagnostics
anamnesis monitor                     # watch Work, agents, shells and token rates
anamnesis work status --work <id>     # read requirements and progress
anamnesis context query "<terms>"     # find exact source pointers
anamnesis context audit-instructions  # inspect instruction size and duplicates
anamnesis apply --dry-run             # preview managed updates
anamnesis upgrade --apply             # upgrade the CLI and safe registered projects
```

`upgrade --apply` skips and reports moved, conflicting, or user-modified
projects. Use `anamnesis projects plan` to preview every registered project.
Run `anamnesis --help --all` for the complete command reference, and add
`--verbose` or `--json` to supported commands for more detail or automation.

### Terminal monitor

Run `anamnesis monitor` at the project root in a second terminal.
Press **w** to inspect Work, **Enter** to expand a row and **q** to exit.
Claude Code token rates, subagents and background shells are included.
Use `--once` for a snapshot or `--codex-usage` for Codex token rates and
weekly quota. See the [monitor guide](docs/MONITOR.md) for filters,
activity collection and how to read Watch and hook status.

## Claude Code and Codex

Both tools share the same project files and Work state. They differ in how work
continues without a new prompt:

| | Claude Code | Codex |
| --- | --- | --- |
| Project context at session start | Native hook | Native hook |
| Work restored after compaction | Native hook | Native hook |
| Procedures in `AGENTS.md` | Hidden from the model; native commands and skills are used | Short pointers to the full manual |
| Continue without a new prompt | [Periodic checkpoint](docs/HOOKS.md#periodic-checkpoint-claude-code-opt-in), opt-in | [Autopilot](docs/AUTOPILOT.md), after you install its hooks |
| Token rates in the monitor | On by default | `--codex-usage` |

Cursor receives project rules. See [adapter parity](docs/ADAPTER-PARITY.md) for
the full comparison.

### Codex Autopilot

[Install the user hooks](docs/AUTOPILOT.md#install-the-hooks) once.
A direct `anamnesis work` command in a main Codex session can then start
an eight-hour guard for its linked, actionable Work. Check it with
`anamnesis autopilot status` and stop it with `anamnesis autopilot off`.
Hooks can keep a turn open. Follow-ups after it ends require a running
Orca watcher. For parallel tasks, see
[scoped waits and recovery](docs/AUTOPILOT.md#scoped-waits-and-recovery).

### Claude Code checkpoint

The opt-in checkpoint asks a long-running lead session to check its rules and
open Work at an interval. When the latest request reaches 200,000 input tokens,
or the last hour reaches 10,000,000, it asks for a handoff instead and lets the
session stop. These are local thresholds, not subscription quotas. See the
[input budget](docs/HOOKS.md#checkpoint-input-budget).

## Measured results

The Work benchmark hands a task from one short session to the next, with Work
off and on. Correction turns are charged to the condition that needed them.

| Model | Pairs | Total tokens with Work | Status recall (off → on) |
| --- | ---: | ---: | ---: |
| `claude-opus-5-6` | 18 | **−43.1%** | 73.3% → 100% |
| `claude-sonnet-5-6` | 18 | **−40.4%** | 73.3% → 100% |
| `gpt-5.6-luna` (strict) | 54 | **−50.3%** | 72.6% → 100% |

- **`gpt-6.3-astra` has no token benchmark yet.** Only instruction loading and
  [skill selection](docs/benchmark-evidence/codex-skill-selection/README.md) were
  checked with it, at low effort. The GPT-6 Astra and GPT-5.6 results do not
  carry over.
- The Claude rows are geometric means of paired ratios. The Luna row compares
  average tokens per run. Do not compare models with each other.
- For the delegation and review scenario, the Claude 5.6 runs showed no reliable
  saving.
- These are short handoffs on sanitized fixtures. Savings in daily use are not
  measured.

[Results for every model](docs/BENCHMARKS.md#results-by-model) ·
[Claude 5.6 evidence (Korean)](docs/benchmark-evidence/claude-5-6/README.md) ·
[Luna evidence](docs/benchmark-evidence/work-agent-ab/README.md) ·
[Checkpoint evidence](docs/benchmark-evidence/checkpoint/README.md) ·
[Methodology](docs/AGENT-TASK-BENCHMARKS.md)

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

- [Documentation map](docs/README.md): current guides, proposals and historical records
- [User guide](docs/USER-GUIDE.md): setup, lifecycle, fragments, capabilities
- [Terminal monitor](docs/MONITOR.md): keyboard controls, usage and activity signals
- [Codex Autopilot](docs/AUTOPILOT.md): setup, continuation limits and recovery
- [Hooks](docs/HOOKS.md): briefings, checkpoints and hook registration
- [Agent switching guide](docs/AGENT-SWITCHING-GUIDE.md): move between supported agents
- [Benchmarks](docs/BENCHMARKS.md): results by model and deterministic suites
- [Roadmap](docs/ROADMAP.md): shipped and deferred work
- [Contributing](CONTRIBUTING.md): fragments and project development
- [Changelog](CHANGELOG.md): release history

## License

MIT. See [LICENSE](LICENSE).
