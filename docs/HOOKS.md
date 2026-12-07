# Hook Summaries

`anamnesis hooks summary --append` appends hook runtime summaries here and
writes a `hook-log-summary` runtime evidence record to
`.anamnesis/evidence/events.jsonl`.

The source log is `.anamnesis/logs/hooks.jsonl` by default. Each valid line
uses `schema_version: anamnesis.hook_log.v1` with at least `generated_at`,
`event`, and `status`.

<!-- append-only below -->

## Work `UserPromptSubmit` briefing

The base fragment's Work continuity hook uses dedicated adapters rather than
the generic shell bridge:

- Claude Code installs `.claude/hooks/work-briefing.sh` and forwards the exact
  native JSON stdin to `anamnesis work hook-user-prompt --client claude-code`.
- Codex installs `.anamnesis/codex-native-hooks/work-user-prompt.mjs`, forwards
  the complete input buffer on stdin, and wraps only successful CLI stdout as
  `hookSpecificOutput.additionalContext`.

The handler requires `session_id` plus Codex `turn_id`, or Claude Code
`prompt_id` when that documented field is available. Missing stable identity,
invalid JSON, missing executables, and command failures are fail-open and do
not inject a briefing. Prompt text is decoded only from the documented string
field and is never logged, fingerprinted, or returned. When
`settings.work_prompt_capture` is absent or `off`, it is not persisted. Fresh
`init` projects explicitly configure `bounded`; omission preserves legacy off
behavior.
With `bounded` capture in the reviewed Agentfile, the exact decoded string
re-encoded as UTF-8 is stored temporarily as `client_exact` in the local-private
`.anamnesis/work-prompt-stage/` tree. Lone UTF-16 surrogates fail open rather
than being replacement-encoded. Returned context contains only an opaque stage
ID and the explicit `allocate-same`, `allocate-new`, `retain`, or `discard`
grammar; it never contains the body or a prompt-derived hash. A due briefing
is stored as `injected_unconfirmed`, because additional context proves model
injection rather than visible delivery to the user. Briefing observations are deduplicated without advancing the confirmed
baseline. Codex prompt deliveries receive separate random capture tokens even
when they share a session and turn; retrying resolution with the same token is
idempotent. Tokens locate staged bytes and do not establish authority or select
a Work. See [CODEX-CONTINUITY.md](CODEX-CONTINUITY.md) for delivery limits.

Compact hook context always includes the Work goal/completion contract,
contract delta, configured review gates, changed or at-risk requirement
summaries, next IDs/action, blockers, and an exact `work status --json`
retrieval command. Output uses structural per-section budgets and never cuts a
field or identifier mid-value. If a requested full enumeration cannot fit one
hook context, the adapter emits no partial full list and requires authoritative
status retrieval instead. The Codex registration intentionally omits a status
message, so an `off` policy produces no visible per-prompt UI. The registered
wrapper performs a local fail-open preflight and avoids starting the CLI when
both prompt capture is off and the session has no linked Work cursor.
When the local preflight sees a bounded candidate, it asks the installed CLI
to validate the complete Agentfile through the canonical schema before raw
prompt bytes cross the wrapper boundary. Invalid or ambiguous configuration
cannot authorize capture; linked-work reconciliation receives only a
whitelisted payload with an empty prompt when capture is not authorized.

Stage resolution is a foreground command, never an automatic current-cursor
allocation. Accepted same/new decisions publish one immutable source envelope
and append the typed Work ledger; ambiguous prompts may be retained with a
truthful immutable `provisional` envelope and bound later without rewriting
it; interruptions/non-requirements first commit a content-free discard receipt
and then delete the raw stage. Bounded GC uses the same stage locks, so it
cannot remove a prompt while allocation is committing. `anamnesis work prompt
gc` is the explicit daemon-free TTL boundary and also recovers expired
body-only, corrupt partial, and stale temporary publication files. Repository
policy controls, caps, or disables capture; users review it in the installation
Git diff and can set `preset: off`.

Contract evidence: [Codex Hooks](https://learn.chatgpt.com/docs/hooks) and
[Claude Code hooks reference](https://code.claude.com/docs/en/hooks). Raw
prompt retention is policy-controlled and bounded; every retained prompt is explicitly
allocated or provisional, while discarded/non-requirement prompts leave no
raw body.

## Work same-turn safe-boundary briefing

Long foreground turns also evaluate the frozen Work reconciliation policy
after meaningful tool boundaries. Codex uses `PostToolUse` for canonical
`Bash`, `apply_patch`, and `Agent` calls. Claude Code uses `PostToolBatch`
instead of concurrent per-tool hooks, filters the batch to `Bash`, `Edit`,
`Write`, `NotebookEdit`, and `Agent`, and ignores subagent-internal batches.

The dedicated wrappers discard tool input, tool output, transcript paths,
prompts, and arbitrary native fields. They send the CLI only documented stable
session/turn or prompt identity plus opaque tool-use IDs and canonical tool
names. Missing stable identity, unsupported/read-only batches, unavailable
executables, and command failures are fail-open and UI-silent. Hooks never
launch an agent, tmux Team, daemon, scheduler, or provider runtime.

Before resolving the foreground CLI, each wrapper derives the canonical
per-session cursor path (including the primary Git worktree root) and skips an
unlinked session. This keeps the default unlinked path to a small local
identity and file-existence preflight instead of paying a full CLI startup.

Claude Code same-turn batching requires the documented `prompt_id` field
available in Claude Code 2.1.196 and later. Older payloads are rejected by the
wrapper before any foreground CLI process is started.

The session cursor keeps a 64-entry FIFO of SHA-256 boundary IDs. Retried or
concurrently delivered events still in that window increment the
meaningful-action counter only once; this is not an unbounded exactly-once log. Counter, FIFO, and optional `injected_unconfirmed` observation commit in
one durable lock-scoped cursor mutation. Hidden injection does not reset the
counter or claim visible delivery; visible confirmation resets the count but
preserves the FIFO against late retries, while a Work switch resets the whole
reconciliation state. Tool boundaries use cadence and maximum-silence rules with no synthetic
resume trigger. Terminal Works may be briefed but are never restarted or
continued automatically.

Same-turn context has an 8,000-character structural budget and the Codex hook
sets an explicit positive `additionalContextLimit`. Mandatory retrieval,
completion, delta, gate, next-action, blocker, and authoritative-pointer fields
are preserved. A requested full requirement list is all-or-none; when it does
not fit, the foreground agent must retrieve `work status --json` before the
visible briefing. The lock wait is bounded, so hook failure remains fail-open
without weakening the already committed cursor state; the wrapper also bounds
the foreground CLI child to 35 seconds.

## Periodic checkpoint (Claude Code, opt-in)

The checkpoint re-sends a check prompt that you write, so a long session
re-reads its rules and its remaining work at a fixed interval. The model does
the check each time; anamnesis only decides when to send the text.

Set it in the user settings file `~/.anamnesis/settings.yaml` (or
`ANAMNESIS_HOME/settings.yaml`) for all projects. This is the recommended
place. The file has the same shape as the Agentfile `settings:` block: the
top-level `work_policy:` key holds the user Work policy and the top-level
`checkpoint:` key holds this setting.

If you used `~/.anamnesis/policy.yaml`, move it with `anamnesis migrate
settings`. Until then, anamnesis reads `policy.yaml` as the user `work_policy`
while `settings.yaml` has no `work_policy`.

To keep the lead from stopping while other work runs, change `stop_continue`
to `true`.

```yaml
checkpoint:
  enabled: true            # optional: a checkpoint section without it means true
  interval: PT20M          # ISO duration, at least PT1M
  prompt: |                # sent as written, at most 4,000 characters
    1. Re-check the instructions you are following and fix any drift now.
    2. Re-check the work status and the remaining tasks, report them briefly, and run the next action now.
  stop_continue: false     # true: hold one Stop for a check (user layer only)
  wake_timer: true         # mention `anamnesis checkpoint wait` in the Stop reason
  max_unproductive: 3      # stop holding Stop after this many checks without progress
  max_idle_wakes: 6        # stop the wake timer chain after this many wakes without progress
```

One project can also set it in the Agentfile:

```yaml
settings:
  checkpoint:
    interval: PT30M
    prompt: |
      Re-check this project's release rules before the next step.
```

Merge rules:

1. Each field is merged separately: project over user over product default.
2. When no layer sets `enabled` and at least one layer has a `checkpoint`
   section, the checkpoint is on.
3. `enabled: false` in `settings.yaml` always wins. A project Agentfile
   cannot turn on a checkpoint that you turned off.
4. `stop_continue` is on only when `settings.yaml` sets it to `true`. A project
   Agentfile can turn it off but cannot turn it on.

Warning: a project Agentfile `prompt` is text from the repository, and the hook
injects it into your session as written. A shared repository can therefore put
instructions into your session when your checkpoint is on. Rules 3 and 4 limit
this: you can turn the checkpoint off for all projects, and a repository cannot
hold your stops. Read the project prompt with `anamnesis checkpoint show`.

Compatibility: anamnesis 1.26 and earlier validate Agentfile `settings`
strictly and reject an Agentfile that has `settings.checkpoint`. Prefer
`settings.yaml` while other users of a shared repository may run an older CLI.
A `checkpoint` key inside `work_policy` (Agentfile or `settings.yaml`) is a
schema error.

`anamnesis checkpoint show` prints the values in effect and the layer of each
value. `anamnesis context policy configure --scope user --preset recommended`
writes this section with `stop_continue: false`.

Three points use the setting:

1. `PostToolBatch`: when the interval has passed since the last checkpoint of
   the session, the prompt text is added to the same hook output as the Work
   briefing. It works without a linked Work.
2. `Stop` (`work-checkpoint-stop.mjs`, only with `stop_continue: true` in
   `settings.yaml`): the hook returns `decision: block` once with the prompt
   text, with or without a linked Work. This covers a lead that stops while
   teammates or subagents are idle. It does not hold a stop when:
   - `stop_hook_active` is true;
   - the last paragraph of the last assistant message (the text after the
     last blank line) has `?` or `？`;
   - a linked Work is closed or waits for the user (blocked requirement, open
     conflict, review or delegation `ask`);
   - this turn was already held;
   - the progress fingerprint is the same as at the last hold, and either
     `wake_timer` is off or a live `checkpoint wait` lock exists for the
     session. The fingerprint covers the Work ledger head and, for the project
     and each linked Git worktree (at most 16, so teammate worktrees count),
     `HEAD` and a hash of `git status --porcelain`;
   - `max_unproductive` held stops in a row showed no progress. A progress
     change resets this count. A PostToolBatch injection or a wake from
     `checkpoint wait` does not count.

   The full check (the prompt text) runs at most once per interval. The three
   points (PostToolBatch, `checkpoint wait` wake, Stop full check) share one
   "last checkpoint" time in the session state. When the interval has not
   passed since that time, `Stop` does not send the prompt, also when the
   fingerprint changed. A wake from `checkpoint wait` thus resets the interval,
   and the stop right after the wake gets no second full check.

   With the same fingerprint or within the interval, `wake_timer` on, and no
   live wait lock, the hook holds the stop with a one-line reason: the exact
   `checkpoint wait` command that re-arms the timer, without the prompt. This
   keeps the lead waking while only teammates work. This hold happens at most
   once after each checkpoint (`last_rearm_at` in the session state). It does
   not change the last checkpoint time. It counts toward `max_unproductive`
   only when the fingerprint is the same as at the last full check. Within the
   interval, when `wake_timer` is off, a live wait lock exists, wakes are
   paused for no progress, or the re-arm hold was already used, the hook allows
   the stop (reason `within_interval`, or `same_progress` for the same
   fingerprint).

   Limit: a request for a user answer without a question mark (for example
   "Tell me which option to use.") is not detected. End such a message with a
   question mark.
3. `anamnesis checkpoint wait [--for <ISO duration>] [--session <id>]`: a
   background wake timer. It sleeps, re-reads the setting, and prints the
   prompt text (nothing when the checkpoint is off). The last line is the exact
   command for the next timer, with the same `--session` and `--for`. Claude
   Code wakes the session when the background command ends. One timer runs per
   session.

   The timer chain stops by itself:
   - Each wake computes the progress fingerprint. When it is the same as at the
     last wake (or at the start of the first wait), the idle wake count goes up
     by one. A change resets it to 0.
   - When the count reaches `max_idle_wakes` (default 6, about 2 hours at
     `PT20M`), the wake still prints the prompt, but the last line is
     "paused: no progress for N wakes" instead of the next command. While this
     state lasts, `Stop` does not hold a stop to re-arm the timer. Progress
     ends the pause.
   - When the linked Work is closed or waits for the user, the wake prints no
     next command.
   - A wait that starts while the idle pause lasts does not sleep. It prints
     only the "paused" line.
   - Without `--session`, the wait uses the session that a hook recorded most
     recently in the project (or a project state when there is none). It
     stores its counts there, so the idle limit also stops this chain.
   - When git is too slow to finish the check (a git call times out or the
     5-second budget ends), the result counts as no progress. Run
     `anamnesis checkpoint resume` to start again.
   - The fingerprint skips files under `.anamnesis/`, because hooks write
     there on every turn.
4. `anamnesis checkpoint pause [--session <id>]` and
   `anamnesis checkpoint resume [--session <id>]`: turn the checkpoint off for
   one session without a change to any yaml file.
   - Pause records `paused` in the session state. While paused, PostToolBatch
     injects nothing, `Stop` holds no stop (normal and timer re-arm), and
     `checkpoint wait` prints no prompt and no next command. When a live wait
     lock of that session exists and its process is a `checkpoint wait`, pause
     sends it `SIGTERM` and deletes the lock.
   - Resume clears `paused` and sets the idle and unproductive counts to 0.
     When `wake_timer` is on, the last line is the exact command that starts
     the next wait.
   - Without `--session`, both commands use the session that a hook recorded
     most recently in the project, and the output names that session.
   - `anamnesis checkpoint show [--session <id>]` adds the session state:
     paused, next wake time, idle wakes and limit, unproductive stops and
     limit.

### Example: turn off the timer and Stop holds for a short time

The user writes "체크포인트 멈춰" ("stop the checkpoint") in the conversation.
The lead runs:

```bash
anamnesis checkpoint pause
```

The output names the paused session and the stopped wait timer. To start
again, the user asks for it and the lead runs:

```bash
anamnesis checkpoint resume
```

Then the lead runs the wait command from the last output line in the
background.

Each injection (PostToolBatch, Stop reason, wait output) has the line "Re-check
the current state with tools. Do not repeat your previous answer." after its
header, so a woken session checks state instead of repeating its last report.

The wrappers send the CLI only the session ID, prompt ID, and booleans; the
assistant message and transcript stay in the wrapper. Per-session timing lives
in `.anamnesis/checkpoints/` under the Work state root, which ignores itself in
Git, and keeps only a hash of the prompt. Child CLI processes run with
`NO_COLOR=1` and without `FORCE_COLOR`.

### Global install (every Claude Code session)

`anamnesis apply --allow-exec-adapters` installs the checkpoint hooks only in
the project `.claude/`. To run the checkpoint in every Claude Code session,
also in folders without anamnesis and in folders that are not Git
repositories, install the hooks in the user Claude Code settings:

```bash
anamnesis checkpoint install --global --allow-exec-adapters
```

- The command refuses to run without `--allow-exec-adapters`, because it adds
  an executable hook to every session.
- The target is `settings.json` in `CLAUDE_CONFIG_DIR`, or in `~/.claude` when
  `CLAUDE_CONFIG_DIR` is not set. Give `--config-dir <path>` once for each
  folder to target other folders.
- The hook script is `~/.anamnesis/hooks/anamnesis-checkpoint.mjs` (or
  `ANAMNESIS_HOME/hooks/`). The script holds the CLI version and the SHA-256
  of its source. `anamnesis doctor` reports when the script is older than the
  CLI or was changed. To update it, run the install command again.
- The command writes `settings.json` through a symlink to the real file and
  keeps the link. It writes a backup (`settings.json.anamnesis-backup`) in the
  same folder, then replaces the file with a temporary file and a rename. It
  keeps the other keys, the other hooks, and the indent. When the file is not
  valid JSON, it writes nothing and stops with an error.
- anamnesis finds its own entries by the command path
  (`.../hooks/anamnesis-checkpoint.mjs`). It adds no marker key to
  `settings.json`. A second install gives the same file.
- `anamnesis checkpoint uninstall --global` removes only these entries. The
  script file stays, because other config folders can still use it.

The global hooks behave like the project hooks, with these differences:

1. When the project `.claude/settings.json` or `.claude/settings.local.json`
   registers `work-post-tool-batch.mjs` or `work-checkpoint-stop.mjs`, the
   global hook for that event does nothing. The project hook runs, so one
   event runs the checkpoint once.
2. The hook starts the CLI only when the user `settings.yaml` has a
   `checkpoint` section without `enabled: false`. A project Agentfile alone
   does not start the global hook.
3. Outside a project, the session state goes to
   `~/.anamnesis/sessions/<sha256 of the real cwd>/checkpoints/`. "Outside a
   project" means a folder that is not in a Git repository and has no
   `.anamnesis/` or Agentfile, the home folder, or a Git repository whose top
   folder is the home folder. No `.anamnesis/` folder is created there.
4. Without Git and without a linked Work, the CLI cannot see progress. There
   the Stop hook holds a stop at most once per session (reason
   `untracked_progress_limit` after that). `checkpoint resume` allows one more
   hold.
5. Work checks (closed Work, Work that waits for the user) apply only when the
   project has a Work store.

Two Stop events of one session can run at the same time, for example from a
project hook and a global hook. The CLI takes a lock file
(`checkpoints/stop-<key>.lock`, created with `O_EXCL`) for each session. The
second Stop allows the stop with reason `stop_in_progress`. A lock older than
one minute is removed.

### Turn the checkpoint off

Use one of these three ways:

1. Set `enabled: false` in the `checkpoint` section of
   `~/.anamnesis/settings.yaml`. This turns it off in all projects, also when
   an Agentfile has a `checkpoint` section.
2. Set the environment variable `ANAMNESIS_CHECKPOINT=off`. The hooks do not
   start the CLI, and the CLI treats the checkpoint as off
   (`checkpoint show` names the layer `environment`).
3. Run `anamnesis checkpoint uninstall --global` to remove the global hooks.
   Project hooks stay until you remove the fragment from the project.

To stop it for one session only, use `anamnesis checkpoint pause`.
