# anamnesis user guide

This guide contains the operational detail intentionally omitted from the
project README. Start with the [README](../README.md) for the product overview,
quickstart, and current benchmark headline.

## Installation and first setup

Install globally:

```bash
npm install -g @mcprotein/anamnesis
```

A version manager such as mise keeps global npm packages per Node version. A
new default Node version then has no `anamnesis` command. With mise, register
the CLI as its own tool, before the `node` line in
`~/.config/mise/config.toml`, and update it with
`mise upgrade npm:@mcprotein/anamnesis`:

```toml
[tools]
"npm:@mcprotein/anamnesis" = "latest"
node = "latest"
```

Or preview without a global install:

```bash
npx @mcprotein/anamnesis init --dry-run
```

Initialize a project:

```bash
cd /path/to/your/project
anamnesis init --dry-run
anamnesis init --tools all --allow-exec-adapters
anamnesis hooks codex trust --dry-run
```

The last command applies only when you use Codex. Codex does not run a
project's hooks until you trust them. Review the preview, then run
`anamnesis hooks codex trust --apply`. See
[Codex runtime trust](REPAIR.md#codex-runtime-trust).

Run `init` once per project. Omit `--tools all` to use the default tool selection.
The document flags below are alternatives for that initial invocation; do not
run a second `init` after the Agentfile has been created.

Optional document setup:

```bash
anamnesis init --scaffold-docs --allow-exec-adapters
anamnesis init --enhance-docs --allow-exec-adapters
```

`--scaffold-docs` creates missing starter documentation.
`--enhance-docs` adds managed context-review regions to existing documentation
without replacing user prose. When an agent performs setup, the
`anamnesis-init` skill maps one documentation choice to these flags.

### Personal files in a shared repository

In a shared repository, keep the team's `AGENTS.md` and `CLAUDE.md` unchanged
and put the managed regions in personal files instead:

```bash
anamnesis init --agents-md-path .anamnesis/AGENTS.md --claude-md-path CLAUDE.local.md
printf '%s\n' Agentfile .anamnesis/ CLAUDE.local.md >> .git/info/exclude
anamnesis apply --dry-run
```

`apply`, `status`, and `doctor` read the same paths from
`settings.agents_md_path` and `settings.claude_md_path` in the Agentfile.

Codex reads only `AGENTS.md`. When `tools` includes `codex`, `agents_md_path`
must stay `AGENTS.md`, and `init` and `apply` reject any other value. You can
still move `claude_md_path`.

Changing either path turns on personal path mode:

- `init` sets `settings.ontology_file` to `.anamnesis/system_graph.yaml`, so the
  project ontology draft stays out of the shared root. An Agentfile written by
  an earlier release can keep `system_graph.yaml`; `doctor` then reports a
  `system-graph-location` warning and names the file to move.
- `--allow-exec-adapters` still gates hooks, commands, and skills. With the
  flag, anamnesis writes them under `.claude/` only where git ignores the path
  and does not track it. Hooks are registered in `.claude/settings.local.json`
  instead of the shared `.claude/settings.json`.
- Codex native hooks are not registered, because `.codex/hooks.json` and
  `.codex/config.toml` are shared project files. `apply` and `doctor` show a
  warning when the Codex tool is on.

To enable Claude Code hooks, commands, and skills in this mode, add `.claude/`
to `.git/info/exclude`:

```bash
printf '%s\n' .claude/ >> .git/info/exclude
anamnesis apply --allow-exec-adapters
```

anamnesis does not change the project's `.gitignore`, `.claude/settings.json`,
or any other file that git tracks in this mode. It records the hook entries it
adds in `.anamnesis/claude-settings-local.json` and later removes only those
exact entries. A hook that `.claude/settings.json` already registers is not
added again. Organization policies such as `allowManagedHooksOnly` or
`disableAllHooks` can still block these hooks.

If you change a path later, `apply` writes the regions to the new file, leaves
the old blocks in place, and prints which blocks to delete by hand. It prints
this only for an old file directly in the project root or directly in
`.anamnesis/`.

The path rules and the full personal path mode contract are in section 4.6 of
the [Agentfile specification](../specs/agentfile.md).

### Personal instructions

Keep shared constraints in the repository's `AGENTS.md`. Put personal rules in
`~/.anamnesis/instructions/common.md`, outside the checkout. Preview first, then
sync after each edit:

```bash
anamnesis context user-instructions
anamnesis context user-instructions --apply
```

`~/.claude/CLAUDE.md` receives an import of the file. `~/.codex/AGENTS.md`
receives a managed copy. Both commands print JSON. Read these fields before you
apply:

| Field | Meaning |
| --- | --- |
| `missing` | `~/.claude` or `~/.codex` does not exist, so that client is skipped |
| `differentProfile` | `CODEX_HOME` points to another profile whose `AGENTS.md` does not link to `~/.codex/AGENTS.md` |
| `differentClaudeProfile` | `CLAUDE_CONFIG_DIR` points to another profile whose `CLAUDE.md` does not contain the line `@~/.claude/CLAUDE.md` |
| `overrides` | An `AGENTS.override.md` shadows the Codex user file |
| `changed` | Files that differ from the current personal rules |
| `duplicateProjectLines` | Line numbers in the project's root `AGENTS.md` that match a personal rule |

`--apply` stops when a profile differs, when an override exists, or when neither
directory exists. It also stops when someone edited the managed block by hand.
Restart the client session to pick up changes.

The command compares the project's root `AGENTS.md` after it normalizes
whitespace, and ignores headings and lines shorter than 20 characters in your
personal file. `projectBytes` reports the size of that `AGENTS.md`. The command
never rewrites project rules. Review differences in scope and obligations before
you treat similar instructions as duplicates.

To remove the integration, delete only the marked `anamnesis:user` blocks from
the two home files. Keep `common.md` until both are removed. Each home file is
replaced separately. If a run is interrupted, preview again before you retry.

## Active Work defaults and opt-out

When you have no user-level Work policy, a fresh `anamnesis init` writes an
active Work profile to the Agentfile:

```yaml
settings:
  work_policy:
    reconciliation:
      preset: adaptive
    review:
      preset: advisory
    delegation:
      parallelism: auto
  work_prompt_capture:
    preset: bounded
```

Disable only the features you do not want by changing their values to `off`:

```yaml
settings:
  work_policy:
    reconciliation:
      preset: off
    review:
      preset: off
    delegation:
      parallelism: off
  work_prompt_capture:
    preset: off
```

To use one policy in every project, store it in `~/.anamnesis/settings.yaml`:

```bash
anamnesis context policy configure --scope user --preset recommended --dry-run
anamnesis context policy configure --scope user --preset recommended
```

The recommended preset also turns on the
[periodic checkpoint](HOOKS.md#periodic-checkpoint-claude-code-opt-in) for Claude
Code every 20 minutes. A `reconciliation`, `review` or `delegation` section in an
Agentfile replaces the whole user section, but it cannot lower a `required`
review. Checkpoint fields merge one by one. A project cannot turn on a checkpoint
that you turned off, or a Stop hold that you did not turn on. An Agentfile that omits `work_policy` uses
the user policy, and with no user policy the Work features stay off. When a user
policy exists, `init` does not write `work_policy` to the Agentfile. Add
`--project-policy` to keep a copy in the project.

`work_prompt_capture` is an Agentfile setting only, and it is off when omitted.
Review the generated Agentfile in the installation Git diff and set
`work_prompt_capture.preset: off` if prompt staging is not wanted. Executable
hooks and skills remain a separate supply-chain boundary and require
`--allow-exec-adapters`; init output states whether that native automation is
enabled and prints the enabling command when it is not.

## Updating an existing project

Successful `init` automatically registers the canonical project path, filesystem
identity, tool selection, and executable-adapter preference in a private
user-level index. Inspect or update every registered project without visiting
each directory:

```bash
anamnesis projects list
anamnesis projects plan
anamnesis projects apply
```

`projects plan` is read-only. `projects apply` updates only entries whose path
and filesystem identity still match and whose dry-run contains no blocked or
user-modified managed surfaces. Other projects are skipped without preventing
safe projects from updating. Use `projects prune --apply` to remove stale
registrations, or run `projects register --allow-exec-adapters` inside an older
managed project to add it to the index.

The normal package upgrade now reloads the newly installed CLI and synchronizes
the safe registered subset automatically:

```bash
anamnesis upgrade --apply
```

Project-local updates and guided conflict resolution remain available:

```bash
anamnesis upgrade plan
anamnesis upgrade choose

anamnesis apply --dry-run --allow-exec-adapters
anamnesis apply --allow-exec-adapters
anamnesis doctor
```

If the Agentfile needs migration, `upgrade plan` reports that gate before any
rendering or writes. Apply the schema migration, then rerun the plan:

```bash
anamnesis migrate agentfile --apply
anamnesis upgrade plan
```

Read-only upgrade choices execute directly. Local-write and package-install
choices preview by default and require `--apply`.

## Building from source

```bash
git clone https://github.com/MCprotein/anamnesis
cd anamnesis
npm install
npm run build
npm link
```

## Managed project layout

```text
your-project/
├── Agentfile
├── AGENTS.md
├── CLAUDE.md
├── .anamnesis/
│   ├── manifest.json
│   ├── ontology/{base,<fragment>}.yaml
│   ├── ontology/*.bootstrap.yaml
│   ├── task-harnesses/
│   ├── handoff/
│   ├── work-units/
│   ├── codex-instructions/
│   └── codex-native-hooks/
├── .claude/hooks,commands,skills/
├── .claude/settings.json
├── .codex/config.toml
├── .codex/hooks.json
├── .codex/skills/
└── .cursor/rules/
```

`AGENTS.md` is additive. Managed sections are enclosed in
`<!-- anamnesis:region ... -->` anchors; prose outside those anchors is not
owned by anamnesis.

## Lifecycle command reference

| Command | Purpose |
| --- | --- |
| `anamnesis init --dry-run` | Preview first-time setup |
| `anamnesis init` | Install project-managed context |
| `anamnesis apply --dry-run` | Preview library-driven updates |
| `anamnesis apply` | Apply reviewed managed changes |
| `anamnesis status` | Report fragments, drift, ontology, continuity, and evidence |
| `anamnesis doctor` | Run read-only integrity diagnostics |
| `anamnesis migrate agentfile` | Check or apply Agentfile schema migration |
| `anamnesis context index --write` | Build the local source-pointer index |
| `anamnesis context query "<terms>"` | Retrieve exact context source pointers |
| `anamnesis context diagnose` | Find handoff, ontology, document, and evidence issues |
| `anamnesis context resume` | Print a compact resume bundle |
| `anamnesis context policy configure --scope user` | Set the user-level Work policy and checkpoint |
| `anamnesis context user-instructions` | Preview or sync personal instructions |
| `anamnesis work status --work <id>` | Read the requirements and progress of a Work |
| `anamnesis monitor` | Watch Work, agents, and shells in a second terminal |
| `anamnesis checkpoint show` | Show the resolved periodic checkpoint settings |
| `anamnesis autopilot hooks` | Print the Codex Autopilot hook configuration |
| `anamnesis hooks codex trust --dry-run` | Preview Codex hook trust for this project |
| `anamnesis ontology bootstrap` | Refresh deterministic Layer A project facts |
| `anamnesis gc --dry-run` | Preview bounded context and handoff cleanup |
| `anamnesis promote` | Lift a project-local capability into a reusable fragment |

Use `anamnesis --help --all` for every command and option. Release-maintainer
commands are documented in [RELEASING.md](RELEASING.md).

### Human output modes

Primary lifecycle and health commands use a consistent
`verdict → exceptions → actions` layout. `anamnesis monitor` is the exception:
it is an interactive full-screen view. The default view keeps safety-relevant
warnings and repair commands but collapses healthy inventories and provenance.
Add `--verbose` to supported lifecycle, health, hooks, and Work commands when
you need fragment lists, hook commands and hashes, evidence history, file
inventories, review provenance, or generation-boundary details.

`--json` remains the automation interface where supported and does not include
terminal decoration. `NO_COLOR` disables ANSI color, while narrow and
non-interactive terminals automatically use wrapped, plain-text-safe output.

## Generation boundary

| Generated by | Output | Meaning |
| --- | --- | --- |
| CLI (`init`, `apply`) | `AGENTS.md`, static ontology, adapter surfaces | Deterministic managed context |
| CLI (`ontology bootstrap`) | `*.bootstrap.yaml` | Regenerable Layer A facts |
| Agent (`ontology-enrich`) | `*.enriched.yaml` | Evidence-backed Layer B semantics |
| Agent (`doc-freshness-review`) | Review report or requested edits | Semantic prose freshness |
| Agent (`handoff-prepare`) | `handoff/active.md` and archive | Cross-session task state |

The CLI does not crawl arbitrary source or prose into ontology. It generates
facts it can prove; the active agent supplies semantic relationships, intent,
and open questions with evidence.

## Fragment catalog

The always-installed `base` fragment supplies project memory, ontology,
continuity hooks, skills, commands, and task harnesses. Built-in stack fragments
cover Prisma, Kubernetes, NestJS, Next.js, FastAPI, Python/uv, Docker Compose,
Rails, Django, Go, Rust, SvelteKit, Remix, and Nuxt.

Detection rules live in [rulebook.md](../rulebook.md). Create reusable project
capabilities with `anamnesis promote`; authoring details are in
[FRAGMENT-AUTHORING.md](FRAGMENT-AUTHORING.md).

## Capability mapping

| Capability | Claude Code | Codex | Cursor |
| --- | --- | --- | --- |
| Project memory | `AGENTS.md` + `CLAUDE.md` | `AGENTS.md` | `AGENTS.md` |
| Ontology | SessionStart hook | Native SessionStart wrapper + fallback | Rules instruction |
| Executable hook | `.claude/hooks/` | Native wrappers and optional git bridge | Rules fallback |
| Skill | `.claude/skills/` | `.codex/skills/` + fallback | Rules fallback |
| Slash command | `.claude/commands/` | `AGENTS.md` pointer + `.anamnesis/codex-instructions/` | Rules fallback |
| Task harness | `.anamnesis/task-harnesses/` | Same | Same |

The tools do not expose identical native UI. anamnesis targets behavioral
parity: project recall, ontology retrieval, handoff continuity, and operational
guardrails. See [ADAPTER-PARITY.md](ADAPTER-PARITY.md).

## Evidence and benchmarks

Generated public-safe datasets and visualizations live under
[`benchmark-evidence/`](benchmark-evidence/). The main suites cover:

- real-agent Work continuity cost and correctness;
- compact versus full SessionStart context;
- source-pointer retrieval ranking;
- subagent context-contract delivery;
- upgrade compatibility and post-upgrade drift.

See [BENCHMARKS.md](BENCHMARKS.md), [AGENT-TASK-BENCHMARKS.md](AGENT-TASK-BENCHMARKS.md),
and [BENCHMARK-GALLERY.md](BENCHMARK-GALLERY.md) for methodology and claim
boundaries.

## Further reading

- [DESIGN.md](DESIGN.md) — architecture and trust boundaries
- [WORK-UNIT-DESIGN.md](WORK-UNIT-DESIGN.md) — Work ledger and policy model
- [HANDOFF-LIFECYCLE.md](HANDOFF-LIFECYCLE.md) — hot/warm/cold retention
- [AGENT-SWITCHING-GUIDE.md](AGENT-SWITCHING-GUIDE.md) — cross-agent continuity
- [ROADMAP.md](ROADMAP.md) — current delivery status
- [REPAIR.md](REPAIR.md) — repair playbook
- [HOOKS.md](HOOKS.md): hook events, checkpoint, and limits
- [MONITOR.md](MONITOR.md): terminal monitor
- [AUTOPILOT.md](AUTOPILOT.md): Codex Autopilot
