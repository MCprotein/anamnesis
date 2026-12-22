# Terminal monitor

[README](../README.md#terminal-monitor) · [Codex Autopilot](AUTOPILOT.md) · [Hook reference](HOOKS.md#codex-autopilot)

Run `anamnesis monitor` in a second terminal at the project root. No tmux
or model calls are needed. Use `--project-root PATH` to select another
project and `--once` for a snapshot. The display refreshes every five seconds.

The interactive header shows Autopilot status and, with `--codex-usage`,
weekly quota remaining and the project's five-minute rate (uncached input
plus output per minute). Click the Autopilot row or press `d` for diagnostics
without changing the selected Work. Compare the 5- and 15-minute columns,
use `[` and `]` to page through long diagnostics, and press Esc to collapse.
A delayed local check stays visible when folded. The `--once` report retains
the full breakdown.

## Navigate Work

Overview (1) and Work (2/w) show open units. In Work, click a title or
press Enter to expand or fold its rows in place. Multiple units and evidence
sections can stay open. Use ↑/↓ or j/k to select rows and n/p to jump between
units. Esc folds the focused detail or moves up to its parent.
Each unit starts with unfinished rows. Click its filter directly or use t (all),
u (unfinished), b (blocked), v (awaiting verification) or g (goals). The six
status counts include waived tasks and show goals separately.
Use 3/a/s for the combined agent and shell view, Tab to
switch views, Page Up/Down to move faster, r to refresh and q to exit.
In terminals supporting SGR mouse reports, click tabs, work cards or
requirement rows and use the wheel to navigate. Enter or Space toggles
details inline. Wide terminals show activity side by side. The plain --once output includes archived work.
The Work view reads the ledger and optional `monitor.json` goal_ids.
Verification and estimates exclude goals, waived and blocked tasks.
The estimate weights verified, implemented, in-progress and pending tasks
at 1, 0.7, 0.3 and 0. Orca CLI reports task and terminal states separately.
It can show a limited recent page. Git worktrees are included.

## Usage and local token counts

Run `anamnesis monitor --codex-usage` to add a usage row while the monitor
is open. It reads the active Codex account's weekly remaining percentage
via the local Codex app server every three minutes (amber at 50% or less,
red at 40% or less). Missing weekly data is shown as unknown. No model
turn, checkpoint, account change or automatic stop is scheduled.

The separate 60-minute totals use cumulative token deltas from local
Codex rollout files under `$CODEX_HOME/sessions` (default `~/.codex/sessions`).
They include available subagent logs and cached input once. Attribution
uses the starting directory and known worktrees. Shared history can span
accounts. Archived or missing logs are excluded. A partial indicator flags
detected gaps or unfinished reads. Only complete lines are processed, up to
256 MiB per refresh. Session metadata and usage counters stay in memory.
Raw counts do not predict subscription charges. Omit the flag to disable
both reads.

## Claude Code usage and activity

Run `anamnesis monitor --claude-usage` to add Claude Code. Combine it with
`--codex-usage` to see both tools in one screen. No hook, model call or
network request is used, and nothing is written to disk.

The monitor reads transcripts changed in the last hour under
`$CLAUDE_CONFIG_DIR/projects` (default `~/.claude/projects`), including
subagent transcripts. The first read starts near the end of each file, then
only new complete lines are read, up to 256 MiB per refresh. A partial
indicator flags unfinished or unreadable input. Profiles that link to the
same `projects` folder share one total.

| Value | Meaning |
| --- | --- |
| `비캐시` | Input, cache writes and output. Cache reads are excluded. |
| `캐시 포함` | The same value with cache reads. |
| `서브에이전트` | The part used by subagents and teammates, with cache reads. |
| `프로젝트` | Messages whose working folder is in this project or its worktrees. |

Each response is counted once, even when a resumed or forked session copies
it. The numbers do not predict subscription charges, and Claude quota is not
shown.

Subagent rows show the agent type, start, end and the last six characters of
the identifier. A teammate without a stored type shows as `teammate`, never
by its name. An agent ends when Claude Code marks it finished. Without
that mark, a write within 90 seconds is an estimate of activity, then the
end stays unknown. A long tool call or an idle teammate looks the same.

Shell rows cover background shells only, including those that subagents
start. They end on a completion notice or a successful stop. A shell that
started before the first read window can be missing. Rows disappear when
their transcript is unchanged for an hour. Message text, commands,
descriptions and agent names are never kept or displayed.

## Codex agent and shell activity

For native Codex events, run `anamnesis monitor --codex-hooks` with the
installed CLI. Review and append its four arrays to the matching events in
`$CODEX_HOME/hooks.json`, preserving other entries. Review trust in Codex
and start a new session. Regenerate the entries if Node or the install moves.
This opt-in collector stores hashed identifiers, timestamps, role or simple
command names in `~/.anamnesis/monitor`. It never reads transcripts.
A stop event does not establish resource release. Unpaired starts remain
visible, including missed stops. Paired records are hidden after a day and
pruned periodically. The monitor cannot stop agents or terminals.

When no recent unpaired agent start is available, the monitor can also
show native Codex activity from the local SQLite databases using the
`sqlite3` CLI. It matches both parent and child directories to the project
and known worktrees. A shared database can include multiple accounts.
Recent tool activity or receipt within 90 seconds is an estimate. Sending
a result does not prove release. Unsupported schemas degrade to unknown
or hook-only output. The monitor reads agent names, timestamps and event
metadata locally and does not display message bodies.

Agent and shell rows show start and end times in KST, including the date
for earlier days. The monitor checks the project hook directory every half
second alongside its regular refresh. A start alone suggests activity for
90 seconds, then the end remains unknown. Shell times cover tool calls,
which can return before a background process exits. Agent times cover a
response or, for SQLite observations, thread creation and result delivery.
Missing times, including unavailable Orca terminal timestamps, stay unknown.

## Autopilot status

Check the Work ID and deadline (KST) before interpreting a row. The
monitor includes linked worktrees for the current account. An active
guard can still have limited coverage.

| Signal | What it tells you |
| --- | --- |
| `AUTOPILOT ON (제한)` | At least one active guard lacks a recent Watch or hook signal. Hook-only operation normally shows this label. |
| `AUTOPILOT OFF` | No active guard. Look for a recorded reason and Work ID, such as `시간 만료` (expired) or `사용자 중단` (interrupted). |
| `터미널 지정` | A target was selected for Orca follow-ups. Check Watch separately. |
| Watch ON | The coordinator successfully observed the target within 90 seconds. |
| `훅 최근 수신` | A Codex hook arrived within five minutes. An idle session can have no recent hook. |
| `진행`, `승인`, `대기` | Counts from the Work plan distinguish independent tasks from tasks that need permission or a dependency. |

Watch and hook times show the last recorded signals in KST when available.
The monitor only observes. Closing it leaves Autopilot running.
See [troubleshooting](AUTOPILOT.md#troubleshooting) to check a specific
thread, restore Watch or disarm the guard. The optional activity collector
above and the [Autopilot hooks](AUTOPILOT.md#install-the-hooks) serve
different purposes.

## Token diagnostics

Run `anamnesis monitor --codex-usage`. Compare tokens per minute with
the preceding non-overlapping window. Event counts measure usage updates.
The 60-minute linked amount covers only main-session deltas bracketed by
observations of the same guard. Unattributed usage includes child sessions
and ambiguous intervals across the local account. Incomplete samples
suppress comparisons. Delivery, receipt and work verification are separate.

The local and project rates exclude cached input on the additional
`비캐시 입력+출력` row. Both rates include output once. The next row compares
the preceding 5 and 15 minutes and shows current child-session rates.
The local 15-minute row counts uncached input on the first usage increase
within two minutes after a ContextCompaction completion. A recovered dip
requires three samples from one session within 90 seconds. Cache reuse
falls from at least 80% to at most 25% and returns to at least 80%.
The middle input has at least 50,000 uncached tokens and both neighboring
inputs are within 20% of its size. Post-compaction input takes precedence.
These counts describe observed input, not avoidable waste or billed units.
Incomplete counters show an unknown rate. A partial scan hides breakdowns.

Three consecutive identical supported queries or failed test runs within
five minutes flag a possible repeat. Comparison needs structured exit and
output fields. The monitor keeps local keyed fingerprints, removes expired
samples on refresh and never stores command text or output in these samples.
This signal does not change the existing limits or establish waste.
See the [validation plan](plans/autopilot-efficiency-validation.md).
