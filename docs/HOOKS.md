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
names. The one exception is the checkpoint command: it gets the path of this
session's transcript (never its content) to count agents and cache use (see
[Hook-counted numbers in the checkpoint text](#hook-counted-numbers-in-the-checkpoint-text)). Missing stable identity, unsupported/read-only batches, unavailable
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
    1. Re-check the instructions you are following, fix any drift now, and report each drift and fix.
    2. Re-check the work status and the remaining tasks, report them to the user item by item, and run the next action now.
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
     `checkpoint wait` does not count. The stop held after a wake counts
     only with the same fingerprint (see below).

   The full check (the prompt text) runs at most once per interval. The
   PostToolBatch injection and the Stop full check share one "last
   checkpoint" time in the session state. When the interval has not passed
   since that time, `Stop` does not send the prompt, also when the
   fingerprint changed.

   A wake from `checkpoint wait` with a session does not send the prompt and
   does not change the last checkpoint time. It records `wake_due_at` (the
   check is due) and sets the next probe time to now. The next PostToolBatch
   of the session then injects the prompt, also within the interval, and
   writes the pending report file as for any injection. When the turn ends
   without a tool batch, `Stop` runs the full check, also with the same
   fingerprint. This hold counts toward `max_unproductive` like the re-arm
   hold that followed a wake before: only when the fingerprint is the same as
   at the last hold. After a wake that reached the idle pause, the hold does
   not count, because such a stop was allowed without a count before. The
   hold sets the last checkpoint time to the stop time. A check (injection or
   Stop full check) and `checkpoint pause` clear `wake_due_at`. After the
   check, the stop gets no second full check within the interval.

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

   Report check: every checkpoint text (PostToolBatch, Stop, and the
   `checkpoint wait` output without a session) asks the agent to write a
   report to the user that starts with a line beginning with `[checkpoint]`.
   The PostToolBatch text also asks for one `[checkpoint]` status line at the
   start of the final reply of the turn. Only a PostToolBatch injection is
   checked. The other `Stop` holds ask for the report but do not check it.

   With `stop_continue: true`, a PostToolBatch injection writes its turn hash
   and time to `briefing-<session key>.json` next to the session state file.
   It does not change the session state file, so an older CLI still reads
   that file. When this write fails, the checkpoint text is still injected.
   At the next `Stop` that reaches the CLI, the CLI moves this file to a
   private name, reads it, and deletes it.
   The hook checks only whether a line of `last_assistant_message` starts
   with `[checkpoint]` (case does not matter). Before the tag, it skips
   spaces, a list or quote head (`-`, `*`, `+`, `>`, `1.`), heading `#`, and
   the emphasis or code marks `` ` ``, `*`, `_`. Lines inside a code fence
   (closed only by the same fence character with at least the same length)
   and indented code lines (4 spaces or a tab, not a list or quote item) do
   not count. The hook sends only this yes/no value (`briefing_present`) to
   the CLI, never the message text.

   When the file names this turn, is not older than the interval, and the tag
   is missing, the hook holds the stop once (reason `briefing_missing`). The
   reason asks for the report as the final reply, with the prompt text, the
   re-check line, and the evidence line. It lets the agent use tools only to
   re-check the items of the check, and no other new work. This hold uses
   the one-hold-per-turn rule, does not count toward `max_unproductive`, and does not change the last
   checkpoint time. With `wake_timer` on, it also counts as the re-arm hold
   (`last_rearm_at`), because its reason has the `checkpoint wait` line. It
   does not happen when the rules above allow the stop first (for example a
   question, `stop_hook_active`, a paused checkpoint, or a Work that waits for
   the user). A file from another turn, an old file, a `Stop` without a turn
   id, an adapter without `briefing_present`, or a file that cannot be read
   does not hold a stop. A report written only between tool calls is not
   seen, because `last_assistant_message` holds only the final reply.

   Evidence check: a report that the agent writes from memory says "kept" for
   rules that it did not check. To find this without reading the transcript,
   the PostToolBatch wrapper adds `checkpoint_tool_tracking: true` to the
   envelope that it sends to the checkpoint CLI. Only then does the injection
   write `tool_after_injection: false` to the pending file. The batch that
   injects the text does not count. At each later PostToolBatch of the same
   turn, the wrapper reads the pending file. When it names this turn and the
   value is `false`, the wrapper runs the CLI once, also before the next probe
   time, and the CLI sets the value to `true`. Any tool batch counts,
   including a batch of read-only tools, except a batch in which every call
   is a Bash command that runs only `anamnesis checkpoint ...` (for example a
   new `checkpoint wait`). The command must be one plain command: a path to
   `anamnesis`, `npx [-y] [@mcprotein/]anamnesis`, `node <path>/index.js`, or
   `npx tsx <path>/index.ts`, then `checkpoint`, with no `;`, `&`, `|`,
   `<`, `>`, backtick, `$(`, or line break. For such a batch the wrapper
   sends only `checkpoint_only_batch: true`, never the command text, and the
   CLI does not set the value. An older CLI ignores this field and counts the
   batch as before.

   When the file names this turn, is not older than the interval, the tag is
   present, and the value is still `false`, the hook holds the stop once
   (reason `evidence_missing`). The reason asks the agent to re-check each
   item with tools and to write the report again, with the re-check line, the
   evidence line, and the prompt text. The missing-report check comes first,
   and both checks share the one-hold-per-turn rule. A question,
   `stop_hook_active`, a paused or disabled checkpoint, and a Work that waits
   for the user allow the stop as before. A pending file without
   `tool_after_injection` (written for an older wrapper) never causes this
   hold, so a new CLI with an older installed wrapper does not hold a stop for
   evidence. When the CLI cannot write the mark, one extra hold can occur.
   In that case the value stays `false`, so the wrapper runs the CLI again at
   each later tool batch of the same turn (for example, when a newer CLI wrote
   a pending field that this CLI's strict schema rejects). This cost stays in
   that one turn, and the one-hold-per-turn rule still applies.

   Like the missing-report hold, this hold does not count toward
   `max_unproductive` and does not change the last checkpoint time. It
   records the turn (`last_block_turn`) and the check time (`checked_at`).
   With `wake_timer` on, it also counts as the re-arm hold (`last_rearm_at`),
   because its reason has the `checkpoint wait` line.

   Limit: the evidence check sees only whether a tool batch ran after the
   injection. It does not see which tool ran or whether the report uses its
   result. A report written before a later tool batch for other work passes
   the check. The evidence line in the text covers the rest: "For each claim,
   write the tool you ran in this check and its result (a count or an ID). If
   you did not check it with a tool in this check, write that it is not
   checked. Fix a violation first, then report what you fixed."

   Limit: a request for a user answer without a question mark (for example
   "Tell me which option to use.") is not detected. End such a message with a
   question mark.
3. `anamnesis checkpoint wait [--for <ISO duration>] [--session <id>]`: a
   background wake timer. It sleeps, re-reads the setting, and marks the
   check as due in the session state (nothing when the checkpoint is off).
   It prints two short lines. The first says that the check is due and that
   the hook adds the check text after the next tool call. It does not print
   the prompt, because
   Claude Code reports only "completed" for a background command and the
   agent does not always read its output; the PostToolBatch injection is the
   one path that delivers the prompt and starts the report and evidence
   checks. The last line is the exact command for the next timer, with the
   same `--session` and `--for`. Claude Code wakes the session when the
   background command ends. One timer runs per session. A wait with no
   session (no `--session` and no session recorded by a hook) still prints
   the prompt and records the check time, because no hook reads the project
   state.

   The timer chain stops by itself:
   - Each wake computes the progress fingerprint. When it is the same as at the
     last wake (or at the start of the first wait), the idle wake count goes up
     by one. A change resets it to 0.
   - When the count reaches `max_idle_wakes` (default 6, about 2 hours at
     `PT20M`), the wake still marks the check as due, but the last line is
     "paused: no progress for N wakes" instead of the next command. While this
     state lasts, `Stop` does not hold a stop to re-arm the timer. Only the
     stop right after the pausing wake can be held once with the full check,
     when no tool batch delivered the check text; it does not count. Progress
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

### Hook-counted numbers in the checkpoint text

A lead can misread a tool result. In one session with 31 teammates, the lead
read 29 waiting teammates in a roster as names that were already off, and did
not stop them through 9 checks in 3 hours. So the checkpoint text now carries
numbers that the hook counts itself. The PostToolBatch injection and the
`Stop` holds with the prompt text (full check, `briefing_missing`,
`evidence_missing`) put this block after the prompt text:

```text
Counted by the hook from this session's transcript (lead session file):
- Teammates started: 31. Ended (TaskStop or shutdown notice): 2. No end record: 29: name-a, name-b, ... (+N more). No end record does not prove it is running; check with ListAgents, then TaskStop each finished one.
- Background subagents started: 5. Finished: 4.
- TaskStop results: stopped 28, no task found 2, not running 1, other errors 0.
- Cache hit rate (lead only): since last check (2026-12-16T00:00:00.000Z) 97.3%, whole session 98.1%.
```

Sources in the session transcript (JSONL):

- Teammate start: a tool result with `toolUseResult.status` `teammate_spawned`.
  A new start with the same name starts a new generation of that name.
- Teammate end: a `TaskStop` result with "Successfully stopped". The CLI
  pairs the result with its `TaskStop` call by `tool_use_id` and takes the
  name from the call input `task_id`, because the result `task_id` is an
  internal ID. A `teammate_terminated` system message "<name> has shut down."
  also ends the name.
- Background subagent: `async_launched` (ends at a `<task-notification>`
  with a status other than `running`, or at a successful `TaskStop`) and
  `completed` (a foreground subagent, ended at once). Claude Code can record
  a completion notice only as an `attachment` line (`attachment.type`
  `queued_command`, `commandMode` `task-notification`, text in
  `attachment.prompt`) and never as a user line. The CLI reads those lines
  too. Before this, 7 of 44 finished background agents in one lead session
  had no end record. A notice in both forms ends the agent once.
- Revival: a `SendMessage` result with `success: true` and
  `resumedAgentId` / `revivedAgentId` opens the agent again.
- `TaskStop` results: stopped, "No task found", "is not running", and other
  errors.
- Cache hit rate: `cache_read_input_tokens / (input_tokens +
  cache_read_input_tokens + cache_creation_input_tokens)` of assistant
  messages, each `message.id` once. "Since last check" counts the lines
  from the byte position where the last check ended (the line after the last
  complete line) to the end of the file. It does not use times, because one
  message is split over several lines with the same usage. The last 16
  message IDs before that position are stored, so a message split over the
  position counts once. Lines of subagent and teammate transcripts are not in
  the lead file, so the rate covers the lead only.
- Fewer than 5 messages since the last check: the rate is shown with
  "(N messages)", because the first messages of a session have a large cache
  write and a low rate.

"No end record" is not proof that an agent runs. A user can close it in the UI
without a `TaskStop` call. The line asks the lead to check with ListAgents and
to stop each finished agent.

Cost and limits:

- The wrappers send `checkpoint_transcript_path` only when the path is
  absolute and its file name is `<session_id>.jsonl`. They never send the
  transcript content. The PostToolBatch wrapper sends the path only on the
  checkpoint path, not to the Work-only command.
- A wrapper older than 1.28.7 sends no path. For a Claude Code session the
  CLI then finds the file by the session id (Codex does not do this):
  1. The config folder is `CLAUDE_CONFIG_DIR` when it is an absolute path,
     else `~/.claude`. Only that one folder is searched.
  2. First it tries `projects/<folder name>/<session_id>.jsonl` for
     `CLAUDE_PROJECT_DIR` and the hook cwd. The folder name is the absolute
     path with every character that is not a letter or a digit changed to
     `-` (`/Users/me/codes/app` becomes `-Users-me-codes-app`). This rule is
     observed in Claude Code folders. It is not a documented contract.
  3. Else it looks in every folder under `projects/` (at most 2000, at most
     100 ms). It uses the file only when exactly one folder holds
     `<session_id>.jsonl`. This also covers a cwd in a subfolder and a long
     path that Claude Code shortens. When this scan finds no file or more
     than one, the time is stored in
     `checkpoints/locate-miss-<session key>.json`, and the scan does not run
     again for 10 minutes. Step 2 still runs at each check.
  4. The session id must match `[A-Za-z0-9][A-Za-z0-9._-]*`. The project
     folder and the file must not be symbolic links. The file must be a
     regular file of the current user. The `projects` folder may be a link
     (a Claude profile manager can link a profile's `projects` to
     `~/.claude/projects`), but it must lead to a folder of the current
     user. The CLI keeps the path under the config folder, the same path
     that a new wrapper sends. It opens the found file with `O_NOFOLLOW`
     (where the platform has it) and checks again after open that it is a
     regular file of the current user.
  5. The found path is stored in the stats state and checked again at the
     next check, so the search runs once per session. The block then has one
     more line: "Note: transcript found by session id; the hook wrapper is
     old (run `anamnesis apply --allow-exec-adapters`)."
  The real fix is a wrapper update with that command.
- The CLI reads only new bytes. It stores the read offset, the file inode,
  the token totals, agent names and IDs, the `TaskStop` targets that wait
  for a result, the end position of the last check, and the time of the last
  counted message in `checkpoints/stats-<session key>.json`. It stores no
  message text. It stores a path only when it found the file by session id. The offset and the totals are written together
  with one rename, so a PostToolBatch and a `Stop` that write at the same
  time keep matching values.
- It parses only lines that contain a marker (`"usage"`, `teammate_spawned`,
  `TaskStop`, `<task-notification>`, and a few more). It stops a line read at
  a partial last line and keeps it for the next check.
- It skips a single line longer than 4 MB (for example a large tool output)
  and does not parse it. The token usage on a skipped line is not counted.
  When the skip continues past the end of one check, the next check skips to
  the end of that line first.
- One check reads for at most 400 ms or 128 MB. First it reads the part
  since the last check (at most 150 ms or 64 MB), then it continues the
  whole-session read with the rest of the time. A larger backlog (for
  example a long session at the first check after an update) is read over
  several checks. Until then the block still shows numbers:
  - "since last check" is exact from the second check on, because that part
    is read from its own start position. When the part is larger than 64 MB,
    the value has "(first X of Y MB of this interval)". At the first check it
    says "(first check) see whole session".
  - "whole session" has "(first N% of transcript read, up to <time of the
    last counted message>)". The early part of a session has a lower rate.
  - One more line names the read part: "Partial: the first N% of the
    transcript is read (X of Y MB, up to <time>); the counts above cover
    that part, and the next check continues."
  Measured on a 311 MB transcript before this change: about 400 ms each for
  2 checks, then 220 ms.
- "not checked" stays only when no transcript is found, the path is not
  accepted, the file is not a regular file or cannot be read, or the token
  total is 0. The block then says "not checked (<reason>)" and adds the
  command that counts the numbers now (`anamnesis checkpoint stats
  --session <id>`). The checkpoint text is still sent.
- When the file was replaced (new inode) or became shorter, the CLI counts
  again from the start in the same check. The block shows the new counts and
  one more line: "Note: transcript was replaced; counted again from the
  start."

### Count the numbers by hand: `anamnesis checkpoint stats`

`anamnesis checkpoint stats [--session <id>] [--transcript <path>] [--json]`
prints the same block from the whole transcript. Use it when the checkpoint
text has no numbers.

- It reads the whole file with no time or size limit. It never writes the
  stats state, so the "since last check" value of the hook stays correct.
  "Since last check" starts at the end position that the hook stored at its
  last check.
- `--transcript <path>` must be absolute and named `<session id>.jsonl`.
  `--session <id>` finds the file as the hook does.
- Without either flag, it uses the newest transcript of the project folder
  (`CLAUDE_PROJECT_DIR` and the cwd) and prints that session id. When two or
  more transcripts of that folder changed in the last 10 minutes, it picks
  none: it lists them and asks for `--session`, because several sessions can
  run in one project. When the folder has more than 1000 transcripts, it
  also picks none and asks for `--session`.
- It does not show the "transcript was replaced" note. It always counts from
  the start, and its path can be spelled unlike the path that the hook used.
- The exit code is 1 when no transcript is found.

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

The PostToolBatch context, the Stop hold reason, the timer re-arm reason, and
the wait output have the line "Re-check the current state with tools. Base
every answer on what you find now, not on an earlier answer." after their
header, so a woken session checks state instead of repeating its last report.
The PostToolBatch context, the Stop hold reason, the missing-report Stop
reason, and the wait output also tell the agent to answer each item of the check separately,
and state that the user set the check and that it is not a notification, so a
rule to answer notifications in one line does not apply to the report. The
`[checkpoint]` line at the start of the final reply is a status line and does
not replace the report. The PostToolBatch context, the Stop hold reason, the
missing-report reason, and the missing-evidence reason also have the evidence
line: each claim names the tool that ran in this check and its result, an
unchecked claim says that it is not checked, and a violation is fixed before
the report.

### Example: write check items that a tool can count

A question such as "Did you keep the rules?" lets the agent answer from
memory. Write each item as a number that a tool returns and the action for a
violation:

```yaml
checkpoint:
  prompt: |
    1. Idle teammates: count teammates that finished but still run (team
       status tool). Target: 0. Violation: shut them down, then report the
       count before and after.
    2. Open pull requests of this flow: count them with `gh pr list --head
       <branch>`. Target: 1. Violation: push to the open pull request and close
       the extra one.
    3. Failed checks: count failed checks with `gh pr checks`. Target: 0.
       Violation: find the cause and fix it before the report.
    4. Uncommitted files: count lines of `git status --porcelain`. Report the
       number and the reason when it is not 0.
```

Each item gives a tool, a number, and an action, so the report can show
"tool, result, action" and a claim without a tool result is visible.

The wrappers send the CLI only the session ID, prompt ID, booleans, and the
path of this session's transcript; the assistant message and the transcript
content stay out of the envelope. The CLI reads the transcript only to count
agents, `TaskStop` results, and tokens. Per-session timing lives
in `.anamnesis/checkpoints/` under the Work state root, which ignores itself in
Git, and keeps only a hash of the prompt. Child CLI processes run with
`NO_COLOR=1` and without `FORCE_COLOR`.

## Hook registration in personal path mode (Claude Code)

Personal path mode is on when `settings.agents_md_path` or
`settings.claude_md_path` is not the default. In this mode,
`apply --allow-exec-adapters` registers Claude Code hooks in
`.claude/settings.local.json`, not in the shared `.claude/settings.json`.
Without `--allow-exec-adapters`, anamnesis writes no hook files and does not
change `.claude/settings.local.json`.

Claude Code reads hooks from `.claude/settings.local.json` and adds them to the
hooks from the other settings files. A handler that is in more than one
settings file runs once
([hooks reference](https://code.claude.com/docs/en/hooks)). The
[settings reference](https://code.claude.com/docs/en/settings) says that Claude
Code keeps this file out of git only when Claude Code itself creates it, and
that in a worktree Claude Code uses the file at the main checkout's root for
the approvals it saves. anamnesis writes the file in the project root it
applies to.

Rules:

1. anamnesis writes a hook, command, or skill file only when git does not track
   its path and git ignores it. The same check applies to
   `.claude/settings.local.json`. Add `.claude/` to `.git/info/exclude`.
   anamnesis does not change `.gitignore`.
2. A hook that `.claude/settings.json` already registers is not added to
   `.claude/settings.local.json`. The apply report shows a warning.
3. `.anamnesis/claude-settings-local.json` records each entry that anamnesis
   added, as (event, matcher, command). On the next apply, anamnesis removes
   only recorded entries that it no longer needs, and only when all three values
   are the same. It does not remove anything when the record is missing or
   cannot be read.
4. Other keys and user hook entries in `.claude/settings.local.json` stay. When
   the file is not valid JSON, anamnesis does not write it.
5. Organization policies such as `allowManagedHooksOnly` or `disableAllHooks`
   can block these hooks.

`anamnesis doctor` checks the registrations in both settings files. It reports
a legacy or moved registration against the file that holds it, and a missing
one against `.claude/settings.local.json`. When `.claude/settings.json` is not
valid JSON, `doctor` and `apply` show a warning and check only
`.claude/settings.local.json`.

In personal path mode, anamnesis does not register Codex native hooks, because
`.codex/hooks.json` and `.codex/config.toml` are shared project files. `apply`
and `doctor` show a warning instead.

The `SessionStart` ontology hooks read the `settings.ontology_file` location
first and then the other one, in the same order as the CLI. When the Agentfile
sets `ontology_file: .anamnesis/system_graph.yaml`, they read
`.anamnesis/system_graph.yaml` first. Otherwise they read `system_graph.yaml`
first.

## Codex Autopilot

Autopilot is the public name for Codex night mode. Existing
`checkpoint night`, `night-show`, `night-off` and `night-hooks` subcommands,
hook registrations, handoff markers and session files remain compatible.
In a Codex turn, `anamnesis autopilot on` uses the linked Work for eight
hours by default. Without an Orca coordinator it only checks turn end.
`anamnesis autopilot status` and `anamnesis autopilot off` use the same
thread. The monitor shows active guards for this account and project,
including linked worktrees, with their mode, expiry (KST) and Work ID.

Install the command groups printed by
`anamnesis autopilot hooks` in the user's Codex hooks configuration,
preserving other groups. Review and trust those commands and open a new session.
Regenerate after moving the installation. Upgrade older registrations to include
`PostToolUse`. Do not commit machine paths.

With the hooks enabled, a direct `anamnesis work` invocation in a main
Codex session starts an eight-hour guard by default if a matching cursor
already links an actionable Work. A shell script, compound command, or
unlinked session can miss this trigger. The hook never picks a Work by
recency. Use `autopilot off` to opt out even before the first invocation.
Cancellation, expiry and interruption require an explicit `autopilot on`
to start again in the same thread. To switch an existing guard to an Orca
coordinator, turn it off first and then use the coordinator command below.

### Token speed checkpoint

An active guard checks locally on tool completion and before additional
turns. A running terminal watcher also samples locally about once a minute without calling the model. Sessions sharing a Codex sessions directory reuse one sample for
60 seconds. The first pass reads up to 256 MiB. Subsequent passes read
appended rollout data. Private files under `~/.anamnesis/codex-speed`
contain local file paths, working directories, offsets, timestamps and token
counts. No prompts or command output are saved there. Local totals include
cached input and other sessions sharing the directory, including subagents.
They are not account billing units.

- 5 million tokens in 5 minutes, 15 million in 15 minutes or 60 million
  in 60 minutes triggers a short instruction on the existing tool result
  to combine reads and avoid redundant polling. No new model request is
  scheduled. The warning resets after a complete low sample below 4 million
  in 5 minutes. An escalation can notify again after a minute.
- At 15 million in 5 minutes or 30 million in 15 minutes, the soft
  extension gate applies to projects contributing at least 5 million in
  5 minutes or 15 million in 15 minutes. Attribution uses the session
  working directory under the project root. Partial samples and legacy
  caches use the shared gate. A status question uses no extension.
  In addition to increased verified counts, a new artifact reference
  (`artifact:build-42`), passing test reference (`test:pass:run-42`) or
  resolution of a previously blocked requirement can permit one extension
  per verification milestone. Use stable IDs. References are declarations,
  not independent validation. Other eligibility and retry checks remain.
  Even with progress, aggregate usage at 30 million in 5 minutes or
  60 million in 15 minutes blocks extension.
  An unread backlog at the byte cap also
  prevents extension. The guard ends with `token_rate`. An in-flight turn
  continues. These are local heuristics. Missing usage files can hide
  bursts. The separate subscription check still applies.
- `monitor --codex-usage` shows 5- and 15-minute averages in tokens/minute.
  The shared sample time and per-session hook heartbeat are separate.
  PostToolUse sends reminders as model context. No tool events means no
  in-turn reminders. No compaction settings change.

The first tool checkpoint and the next tool completion after each 20-minute
interval remind the lead to check that complex decisions received an actual
exchange of alternatives and counterexamples with the relevant senior role.
This reminder uses the existing hook response. It does not schedule a turn,
create a Work entry or certify that a debate occurred.

### Start and monitor

1. In the target project, start a Codex turn with the authorized scope and
   completion criteria. Select one open Work with actionable requirements.
   The guard checks the Codex cursor and its client session reference.
   If missing, the command prints the corresponding `work switch` command.
   Check the intended Work before switching.
2. To arm a guard manually when it is not active, run inside that turn
   `anamnesis autopilot on --work WORK_ID --for PT8H`.
   The session defaults to CODEX_THREAD_ID.
3. For bounded follow-up turns **instead**, run the following from another
   Orca terminal in the same project root and with the same CODEX_HOME
   while the target is working. Keep this foreground process running.
   Use the target Codex thread ID and Orca terminal handle.

```sh
anamnesis autopilot on --work WORK_ID --session THREAD_ID --terminal TARGET_HANDLE --for PT8H
# From another shell
anamnesis autopilot status --session THREAD_ID
anamnesis autopilot off --session THREAD_ID
```

The local watcher checks its private state every 30 seconds without model
requests. Stop checks the linked Work before asking the model to continue. A repeat
in the same turn requires an increase in verified requirements since the
previous hold and actionable work remaining. The total stays capped at
five holds per window (one minute to twelve hours). A final standalone
`[night:continue]` after that check can schedule an Orca handoff after
15 minutes. The watcher checks the original terminal, session and final
message again. It makes at most four attempts and never retries uncertain
delivery. Two consecutive rounds without a change to requirement status
or evidence end the watch. A required decision, `[night:stop]`,
a pending decision or an interrupt stops continuation. New input stops it
except for an expected Orca notification or a recognized standalone progress
check such as “지금 어디까지 했어?” or “status?”. A progress check clears
a queued wake, preserves expiry and limits, and asks for a short update
before continuing the same Work. Mixed or unrecognized requests and
questions during delivery stop the guard. No other Work is selected.

When a Stop event is missing, the coordinator can also queue a handoff after
observing the same terminal move from working to done with a changed reply.
It requires a standalone continuation marker or both new verified progress
and a direct Korean closing statement of intent to continue. A Korean report
ending with an explicit remaining task or a simple “계속 진행할까요?” can
also resume after one minute if requirement status or evidence changed
without a decrease in verified items. An unchanged report cannot repeat.
Ambiguous
replies, questions, stop signals, approval requests, failed observations and
stale sessions do not trigger a new handoff. Other handoffs retain the 15-minute delay.
All paths share the same retry budget. With no hook history, the watcher
requires the matching handoff to be marked handled and the bound terminal to be working. Otherwise
an unacknowledged handoff ends the guard. If a requirement
is blocked, only already active or implemented siblings qualify for an
independence check. Global gates still stop the Work.

The monitor reports recent successful watcher observations (90 seconds)
separately from hook receipt (five minutes). Missing observations can
also mean inactivity. After stopping a coordinator, run
`anamnesis autopilot watch --session THREAD_ID` from the original coordinator
once its heartbeat expires. This preserves the original deadline and
requires the same terminal identities. Guards created before 1.34 lack
this binding and cannot be reattached with this command.

Before a hold or handoff, the Codex weekly window must be available and
all reported primary and secondary windows must have more than 30% left.
These checks limit extra turns. They cannot cap tokens within a running
turn, cancel an already sent message, recover a crash or guarantee completion.
Use autopilot off to disarm future checks. Stopping the watcher alone disables
delivery but does not remove the Stop hook. No Claude timers are changed.
