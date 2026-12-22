# Adapter Parity Matrix

anamnesis tracks **user-facing parity**, not identical native UI. Claude Code,
Codex, and Cursor expose different primitives, so a capability can be native
on one adapter and a fallback on another while still preserving the same user
outcome.

Status terms:

- `native`: the target tool has a first-class surface for the capability.
- `fallback`: anamnesis renders explicit files or instructions that let the
  agent produce the same user-facing result, but the tool does not provide the
  same native primitive.

The table below is generated from the canonical fixture in
`cli/src/adapters/parity.ts` and locked by `cli/src/adapters/parity.test.ts`.

<!-- adapter-parity:matrix:start -->
| Capability | Purpose | Claude Code | Codex | Cursor |
|---|---|---|---|---|
| `project_memory` | Always-loaded project context and operating rules | **native**<br>`AGENTS.md` region plus `CLAUDE.md` entrypoint<br>tested: continuity acceptance, claude_md renderer | **native**<br>`AGENTS.md` region<br>tested: continuity acceptance, codex registry | **native**<br>`AGENTS.md` region read by Cursor<br>tested: continuity acceptance, cursor registry |
| `ontology` | Structured project facts and ontology slices | **native**<br>`.anamnesis/ontology/*.yaml` plus SessionStart injection<br>tested: continuity acceptance, dogfood check | **native**<br>`.anamnesis/ontology/*.yaml` plus native SessionStart wrapper when exec adapters are allowed; `AGENTS.md` fallback remains<br>tested: continuity acceptance, codex native hook tests | **fallback**<br>`.anamnesis/ontology/*.yaml` plus Cursor rules<br>tested: continuity acceptance, dogfood check |
| `executable_hook` | Event-triggered automation and operational reminders | **native**<br>`.claude/hooks/*.sh` registered in `.claude/settings.json`<br>tested: continuity acceptance, hook renderer tests | **fallback**<br>native wrappers for Codex-supported events (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `PostToolUse`, `Stop`) where installed; `AGENTS.md` hook region plus optional Git pre-commit bridge remain as fallback<br>tested: codex native hook tests, event coverage tests, codex fallback tests | **fallback**<br>`.cursor/rules/*.mdc` instruction fallback<br>tested: cursor MDC tests, registry coverage |
| `skill` | Reusable agent procedure | **native**<br>`.claude/skills/<name>/SKILL.md`<br>tested: continuity acceptance, skill renderer tests | **native**<br>`.codex/skills/<name>/SKILL.md` plus `AGENTS.md` fallback region<br>tested: continuity acceptance, codex fallback tests, real Codex CLI project-skill smoke | **fallback**<br>`.cursor/rules/<name>.mdc`<br>tested: continuity acceptance, cursor MDC tests |
| `slash_command` | User-invoked command procedure | **native**<br>`.claude/commands/<name>.md`<br>tested: continuity acceptance, slash command renderer tests | **fallback**<br>`AGENTS.md` command region<br>tested: continuity acceptance, codex fallback tests | **fallback**<br>`.cursor/rules/<name>-cmd.mdc`<br>tested: continuity acceptance, cursor MDC tests |
| `task_harness` | Task contract for goal, scope, evidence, tests, rubric, and lifecycle | **fallback**<br>repo-local `.anamnesis/task-harnesses/*.yaml` retrieval target<br>tested: task harness renderer tests, context index tests | **fallback**<br>repo-local `.anamnesis/task-harnesses/*.yaml` retrieval target<br>tested: task harness renderer tests, context index tests | **fallback**<br>repo-local `.anamnesis/task-harnesses/*.yaml` retrieval target<br>tested: task harness renderer tests, context index tests |
<!-- adapter-parity:matrix:end -->

## Reading The Matrix

This matrix does not mean every fragment renders every capability on every
adapter. A fragment can still restrict a particular capability with
`adapters_supported` when that behavior would be misleading outside one tool.
The matrix means the adapter has a tested rendering strategy when a capability
is allowed for that adapter.

Known implications:

- Claude Code has the richest native surface today: hooks, slash commands,
  skills, and SessionStart ontology injection are first-class.
- Codex now has native wrappers for SessionStart continuity, supported
  shell-hook events (`UserPromptSubmit`, `PreToolUse`, `PermissionRequest`,
  `PostToolUse`, and `Stop`), and project-local skills when executable
  adapters are allowed. Commands and unsupported hook surfaces still keep
  explicit fallback surfaces because the user-facing goal is continuity, not
  identical UI.
- The base Work continuity hook uses dedicated `UserPromptSubmit` wrappers on
  Claude Code and Codex. Both are fail-open, keep raw prompt text out of
  returned context and diagnostics, require documented stable turn identity,
  and distinguish hidden `injected_unconfirmed` delivery from a user-visible
  confirmation. Cursor has no equivalent native prompt hook and remains on the
  explicit `work brief`/`work switch` command path.
- Same-turn Work cadence uses provider-specific safe boundaries: Codex
  `PostToolUse` with a canonical tool matcher and Claude Code `PostToolBatch`
  once after a parallel batch. Dedicated wrappers forward only stable IDs and
  canonical tool names, never tool input/output or transcript content. One
  lock-scoped cursor mutation and a bounded boundary-ID FIFO make
  concurrent/retried events idempotent. Cursor still has no equivalent native
  lifecycle event.
- After compaction, both Claude Code (`work-compact-resume.mjs`) and Codex
  (`session-start.mjs`) restore the linked Work. Both clients ignore subagent
  events in the Work hooks.
- The periodic checkpoint (`checkpoint` in `settings.yaml` or Agentfile
  `settings`) is native on Claude Code only. `PostToolBatch`
  injects the configured prompt after the interval, the dedicated `Stop`
  wrapper holds one stop for a check unless a linked Work is closed or waits
  for the user (opt-in `stop_continue` in `settings.yaml`), and `anamnesis checkpoint wait` is the background
  wake timer. The project hooks for Codex and Cursor do not deliver this
  checkpoint; there the user or agent can run
  `anamnesis checkpoint wait` by hand. The table below is generated from
  `CHECKPOINT_ADAPTER_SUPPORT` in `cli/src/adapters/parity.ts`.
- Codex has a separate feature, [Codex Autopilot](AUTOPILOT.md). Its user-level
  hooks can continue a turn at `Stop` for one linked Work. The user installs
  them from `anamnesis autopilot hooks`; `init` and `apply` do not. The table
  below does not cover Autopilot.

<!-- adapter-parity:checkpoint:start -->
| Adapter | Batch injection | Stop continue | Wake timer |
|---|---|---|---|
| Claude Code | native | native | native |
| Codex | unsupported | unsupported | manual |
| Cursor | unsupported | unsupported | manual |
<!-- adapter-parity:checkpoint:end -->

- Codex project-local skill discovery was verified with `codex exec -C
  <tmp-project> --ignore-user-config --sandbox read-only` over
  `.codex/skills/anamnesis-smoke/SKILL.md`, which loaded the skill and returned
  the expected sentinel.
- Dogfood now records Codex hook evidence in two lanes: synthetic wrapper JSON
  dispatch and opt-in real Codex CLI execution. The real lane proves
  SessionStart discovery from both isolated `CODEX_HOME/hooks.json` and trusted
  project-local `.codex/hooks.json`, plus `UserPromptSubmit`
  additional-context output before model transport completes. The authenticated
  tool-turn lane proves Bash `PreToolUse` and `PostToolUse` execution through
  the actual CLI.
- If a future adapter cannot preserve project memory, ontology access, or
  handoff continuity, it should be marked as unsupported instead of silently
  rendering partial instructions.
