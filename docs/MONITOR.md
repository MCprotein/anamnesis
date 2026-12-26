# Terminal monitor

[README](../README.md#terminal-monitor) · [Codex Autopilot](AUTOPILOT.md) · [Hook reference](HOOKS.md#codex-autopilot)

Run `anamnesis monitor` in a second terminal at the project root. No tmux
or model calls are needed. Use `--project-root PATH` to select another
project and `--once` for a snapshot. The display refreshes every five seconds.

The interactive header shows Autopilot status and, with `--codex-usage`,
weekly quota remaining and the project's five-minute rate (uncached input
plus output per minute). A Claude Code row with its uncached rate and
subagent share needs no flag, only the `projects` folder. Click the Autopilot row or press `d` for diagnostics
without changing the selected Work. Compare the 5- and 15-minute columns,
use `[` and `]` to page through long diagnostics, and press Esc to collapse.
A delayed local check stays visible when folded. The `--once` report retains
the full breakdown.

## Navigate Work

Overview (1) and Work (2/w) show open units by creation time, newest first.
The Work view opens the newest unit once. In Work, click a title or
press Enter to expand or fold its rows in place. Multiple units and evidence
sections can stay open. Use ↑/↓ or j/k to select rows and n/p to jump between
units. Esc folds the focused detail or moves up to its parent.
In this list, only a Work title has a background color, and the selected one is
blue. The rows inside an open Work are indented, with one line at the left from
the title to `Work 접기`.
Each unit starts with unfinished rows. Click its filter directly or use t (all),
u (unfinished), b (blocked), v (awaiting verification) or g (goals). The six
status counts include waived tasks and show goals separately. The completion
contract and the goals have their own rows, which you can expand. A line
below the rows counts the verified and waived tasks that the filter hides.
Task details show which requirement replaced another.
Use 3/a/s for the combined agent and shell view. In that view, press a or s,
or click a title, to fold the agent or shell panel. Use Tab to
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

`anamnesis monitor` includes Claude Code when its `projects` folder exists.
Add `--codex-usage` to see both tools in one screen, or `--no-claude-usage`
to turn this part off. No hook, model call or network request is used, and
nothing is written to disk.

The monitor reads transcripts changed in the last hour under
`$CLAUDE_CONFIG_DIR/projects` (default `~/.claude/projects`), including
subagent transcripts. For a session that is still running, the limit is six
hours, so idle teammates and long shells stay visible. A shell that started
more than six hours ago is not shown, even if it still runs. The first read
goes back to the start of that window, then only new complete lines are read,
up to 4 GiB per refresh. The search for the start of the window counts too. A partial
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

The monitor reads the project folders first. The part before a cut is not read
later, so a scan over the limit can miss the end of a teammate. Only the
transcript working directory determines project membership. Agent rows use
a separate bounded read of the first and last 256 KiB and the metadata file.
Unchanged transcripts are cached by inode and size. Each section lists all
working rows before waiting ones, each by start time, then the five latest endings. Counts include hidden
endings. Times are KST with elapsed duration. The overview shortens long
rows. The activity tab (3) wraps them, so the whole text is visible.

Agent rows show name, type, model, reasoning effort and description. In the
activity tab, `(bg)` marks an agent that runs in the background. The end recorded by the
parent session wins if the agent wrote nothing later, then a current
finished mark. Otherwise a final
assistant `end_turn` means waiting for a teammate and completed for other
agents. A teammate that accepted a shutdown request is completed. A later
message starts another turn. The row of a main session follows the state that
Claude Code records for the running process: `작업중` while it works and `대기`
while it waits for you. Without that state, the transcript decides.

A green dot that blinks marks a row that works now: `작업중`, or an Orca agent
with the state `working`. A completed row has a gray dot. A hollow
gray dot means that the state or the end is not known. The dots of working
rows turn amber and stop when no update succeeded for 15 seconds or when the
Claude Code records cannot be read. A blue dot means that something started or
is connected, without proof that it works now. The blink shows the recorded state. It does
not measure the output of a process.

| State | Meaning |
| --- | --- |
| `작업중` | Written to within 90 seconds, or a tool call is still open in a running session. The row then shows the tool and its duration. |
| `작업중 추정` | No write for 90 seconds and no other sign. The row shows the age of the last write. |
| `대기` | A main session or a teammate finished its turn and waits for a message. `마지막 턴 실패` or `마지막 턴 중지` shows that an API error or an interruption ended that turn. |
| `완료`, `실패`, `중지` | A recorded end. An API error counts as a failure, an interruption or `TaskStop` as a stop. |
| `종료 추정` | A Monitor passed its timeout, the agent that owned the shell ended its turn, or the teammate that started the shell was stopped or left. |
| `세션 종료` | The process of the session is gone and no end was recorded. This includes work from before a session was resumed in a new process. Its shells then end at the start of the new process. If the monitor starts after that process also ended and left the registry, such work can show another state, such as `세션 미확인`. |
| `세션 미확인` | No write for 90 seconds, and the session is not in the registry of this profile. |

The monitor reads the session ID, process ID and start time in the
`sessions` folder of the profile. A process ID that the system reused can keep a dead session
running in the view. If the agent that owned a shell was resumed before the
monitor started, a shell that ended with its earlier turn can still show as
running. `TaskStop` records only the name of a teammate, so with
equal names the one that wrote last before the stop is marked. A turn or
model outside the tail can be missed.

Background shells and Monitor tasks show their description, and `(monitor)`
marks a Monitor task. The activity tab adds up to 300 characters of the
command, which can contain sensitive arguments. Without a description, the
program name is the title, or the task ID if no program is found. The overview, `--once` and redirected output never
show the command. The monitor cannot stop an agent
or a shell. Stop it in the Claude Code session that owns it.
Notifications distinguish completion, failure and stops. Without an end, a
shell of a running session counts as running. Without a running session it
is estimated after 90 seconds. A start before the scan window can be missed.
The monitor strips terminal controls and never displays
prompt or response text. It keeps these labels only in process memory.

## Claude Code and Codex in one list

The agent panel shows the work of both tools, whichever one you use now. Each
row names its tool, `Claude` or `Codex`. The header counts both:
`작업중 N / 대기 N / 미확인 N / 전체 N`. `작업중` includes `작업중 추정`, and
`미확인` is absent when it is zero. Codex subagents count as rows of their own.
Orca and hook rows are not in these counts.

| Row | What it is |
| --- | --- |
| `Claude · 본 세션` | A main Claude Code session of this project, with the start of its session ID. |
| `Claude · <name>` | A Claude Code subagent or teammate. |
| `Codex · CLI 세션`, `exec 실행`, `앱 세션` | A Codex thread that was started directly in this project or its worktrees. `exec 실행` can also run in another folder, if a Claude Code session of this project started it. |
| `Codex · 플러그인 작업`, `플러그인 리뷰` | A job that Claude Code gave to its Codex plugin. |
| `└ ... Codex · <name>` | A Codex subagent, below the thread that started it. |

A plugin job is shown when a Claude Code session of this project started it,
even if it runs in another repository. The session ID in the job record makes
this link. `폴더` then names the other folder. A job that several profiles list
is counted once. A job record that did not change for six hours is not read.
At its start, a job does not know its thread yet. If the thread is in this
project, both have a row until the plugin records the thread ID, because no
other record links them for certain.
`codex exec` keeps no record of the Claude Code session that started it. The
monitor finds the session in two ways. A thread in another folder has a row only
if one of them is clear, because a missing row is better than a wrong one.

1. **While it runs.** `ps` gives the parent processes of Codex. The nearest
   parent in the Claude Code session registry is the session. The log that this
   Codex process holds open names the thread (`lsof` on macOS, `/proc` on Linux).
   A running monitor keeps this link after the end, also if the parents end
   first. If the process has no such parent, or holds the logs of several
   threads, the thread is not linked, and the second way is not used. Only
   `rollout-*.jsonl` files count as logs, not the output of `codex exec --json`.
2. **If no process was seen**, for example with `--once` after the end. A shell
   call in a Claude Code transcript must fit, and no call of another project and
   no other thread may fit too. The call must have a result and must not be
   refused. It must run in the folder of the thread, at most five seconds before
   the thread started. If a part of the transcripts was not read
   (`부분 집계`), this way is off.

The second way knows only a simple command: `codex exec`, or `cd <folder>` and
then `codex exec`, with `-C` or `--cd` if needed. Variables, `nohup` and
`timeout` before `codex` are also possible. A command that does something else
first, a script, a folder in a shell variable and `codex exec resume` have a row
only if a monitor was open while they ran, or with `--once` during the run. A
Codex that already lost its parents when the monitor first saw it, for example
with `nohup`, looks like one that you started yourself, so it has no row.

The monitor reads process names, not arguments or environment variables. It
keeps the folder of such a command in memory, not the command. `ps` runs on each
refresh if Codex has threads of the last six hours. `lsof` runs only for a new
process, a new turn or a thread that an older process took over. Each has a
limit of one second. If one fails, the other rows stay and the next refresh
tries again. Until then, a thread whose process is not known can still belong to
a call, so it can also keep another thread from its row.

An ended Claude Code session belongs to the folder in the session registry, or
else to the folder where its transcript is, not to the last folder it used.
The reverse is not supported: no record was found that links a Codex thread to
a Claude Code session that it started in another repository, so the monitor
does not show such a session.

Working rows come first, then estimated, waiting and unknown ones. In each
group, Claude Code subagents come before main sessions, and the two tools take
turns. A thread moves up when one of its
subagents works. The overview shows one Codex subagent for each thread and hides
ended ones. The activity tab shows the five latest endings of each thread, and the five
latest threads that ended together with all their subagents. A
plugin job that Claude Code runs in a background shell also has a row in the
shell panel.

| Codex state | Meaning |
| --- | --- |
| `작업중` | A turn is open and Codex wrote to its log within 90 seconds, or the process of the plugin job is alive while a tool call is open for less than an hour. |
| `작업중 추정` | A turn is open, but only one sign is left: the job process is alive, a tool call has no result for less than 30 minutes, or the last write is recent although the job process is gone. |
| `완료`, `중지`, `실패` | Codex recorded the end of the turn, or the plugin recorded the end of the job. A session that is open but has no turn is `완료`. If the turn still writes a minute after the recorded end of the job, for example after a cancel that did not stop it, the turn counts and not the job. A turn that starts within that minute counts if the job had an earlier turn, or while it still writes. |
| `상태 미확인` | No end was recorded and nothing shows that the work continues. A job record that says `running` is not enough. |

The monitor opens `state_5.sqlite` read-only through the `sqlite3` CLI, with
a limit of 1.2 seconds, and reads the last 256 KiB of the logs of the listed
threads. It uses only identifiers, folders, times, models, subagent names, turn
events and tool names. Titles, prompts, commands and results are not shown.
Ended rows leave the list after an hour. An unknown row also leaves after an
hour, or after six hours if a tool call has no result. If the
database cannot be read, the panel says `Codex 기록 조회 불가`.
`--no-claude-usage` also turns off the plugin jobs and the `codex exec` rows of
other folders.

Codex does not record its process ID. If a directly started Codex stops
without a last event, its row can stay `작업중` for 90 seconds, or
`작업중 추정` for 30 minutes while a tool call has no result. A tool that runs
longer without output is `상태 미확인`. For a plugin job, the monitor compares
the start of the process with the start of the job, so a process ID that the
system reused does not count as alive. If `ps` fails or takes more than a
second, a job without a write for 90 seconds is `작업중 추정`, not `작업중`.
Sessions of a Claude Code profile with another `projects` folder are
not visible.

## Codex hook activity

For native Codex events, run `anamnesis monitor --codex-hooks` with the
installed CLI. Review and append its four arrays to the matching events in
`$CODEX_HOME/hooks.json`, preserving other entries. Review trust in Codex
and start a new session. Regenerate the entries if Node or the install moves.
This opt-in collector stores hashed identifiers, timestamps, role or simple
command names in `~/.anamnesis/monitor`. It never reads transcripts.
A stop event does not establish resource release. Unpaired agent starts
remain visible, including missed stops. Paired records are hidden after a day and
pruned periodically. The monitor cannot stop agents or terminals.

A subagent that has a row from the Codex database is shown once, with the state
from the database. Without such a row, its hook row stays if the hooks recorded
the end or if the Codex log shows no end. A hook start without an end is hidden
when the Codex log shows a later end. The monitor finds that end for about six
hours after the last write of the subagent; then the hook row can come back as
`종료 미확인`.

Agent and shell rows show start and end times in KST, including the date
for earlier days. The monitor checks the project hook directory every half
second alongside its regular refresh. A start alone suggests activity for
90 seconds, then the end remains unknown (`종료 미확인`). An interrupted call
can leave no end. A shell without an end is hidden after one hour and returns
if its end arrives. An agent without an end stays. Shell times cover tool calls,
which can return before a background process exits. Agent times cover a
response.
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
| `후보`, `승인 대기`, `의존 대기` | Counts from the Work plan distinguish independent tasks from tasks that need permission or a dependency. |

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
