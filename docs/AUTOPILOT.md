# Codex Autopilot

[README](../README.md#codex-autopilot) · [Hook reference](HOOKS.md#codex-autopilot) · [Terminal monitor](MONITOR.md#autopilot-status)

Autopilot follows one linked Work in a main Codex session. Choose the
behavior you need before starting.

| Goal | What must be running |
| --- | --- |
| Give Codex a chance to finish before the current turn closes | Codex with the user hooks and an active guard |
| Send a bounded follow-up after the turn closes | An Orca coordinator watching the assigned target, in addition to the guard |
| Inspect progress without starting or stopping anything | `anamnesis monitor` in another terminal |

## Install the hooks

1. [Install the CLI](../README.md#quickstart). Run `anamnesis autopilot hooks` to print the configuration.
2. Review and merge the printed command groups into the matching events
   in `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`). Preserve
   other groups. Update older registrations to include `PostToolUse`.
   Regenerate after moving the installation. Keep machine paths private.
3. Review and trust the commands in Codex, then open a new session.

With the hooks enabled, a direct `anamnesis work` invocation in a main
Codex session starts an eight-hour guard by default if a matching cursor
already links an actionable Work. A shell script, compound command, or
unlinked session can miss this trigger. The hook never picks a Work by
recency. Use `autopilot off` to opt out even before the first invocation.
Cancellation, expiry and interruption require an explicit `autopilot on`
to start again in the same thread.

## Start and monitor

1. In the target project, start a Codex turn with the authorized scope and
   completion criteria. Select one open Work with actionable requirements.
   The guard checks the Codex cursor and its client session reference.
   If missing, the command prints the corresponding `work switch` command.
   Check the intended Work before switching.
2. To arm a guard manually when it is not active, run inside that turn
   `anamnesis autopilot on --work WORK_ID --for PT8H`.
   The session defaults to CODEX_THREAD_ID.
3. For bounded follow-up turns, for an existing hook-only guard, use
   `anamnesis autopilot watch --session THREAD_ID --terminal TARGET_HANDLE`
   to attach a coordinator without resetting its budget or deadline. For a new guard, run the following from another
   Orca terminal in the same project root and with the same CODEX_HOME
   while the target is working. Keep this foreground process running.
   Use the target Codex thread ID and Orca terminal handle.

```sh
anamnesis autopilot on --work WORK_ID --session THREAD_ID --terminal TARGET_HANDLE --for PT8H
```

From another shell, check `anamnesis autopilot status --session THREAD_ID`.
To disarm it, run `anamnesis autopilot off --session THREAD_ID`.
Inside the target turn, omit `--session`. Open the
[terminal monitor](MONITOR.md#autopilot-status) to check the Work,
deadline, watcher and hook receipt.

## Automatic recheck

After a new passing test, artifact, verified item or resolved blocker,
the Stop hook and Watch can derive up to 64 candidates from the linked
Work when no plan exists. Only active and implemented-but-unverified
items qualify. Standalone lines such as `r3 승인 대기` and `r4 의존 대기`
exclude those items. A final model marker alone cannot cancel this check.
The lead must verify the current request, permissions, dependencies and
existing workers before continuing. The ledger cannot prove authorization.

Before the first result, a Korean reply ending with a concrete commitment such as `지금 화면 차이를 확인하겠습니다.` can trigger one initial check at the unchanged starting state. It requires zero prior holds and wakes, and cannot override a stop marker or rate limit.

The check consumes the same progress once. An explicit plan takes priority,
including its expiry and stale-head checks. A global stop, decision request,
quota or time limit still blocks recovery. Without prompt hooks, Watch can
only see the final reply and Work changes. Use `anamnesis autopilot off`
for a definitive stop. Keep hooks enabled to detect changes of scope.

## Record the next actions

After updating Work and before replying, the lead can declare which
requirements can proceed independently. Replace these example IDs with
IDs from the linked Work.

```sh
anamnesis autopilot plan --ready r1,r2 --approval r3 --waiting r4,r5
```

Only list authorized, independent requirements already marked
`in_progress` or `implemented_unverified` as ready. Put an item that
needs permission under `--approval` and an item waiting for a dependency
under `--waiting`. Supply at least one ready ID and use each ID only
once. Start eligible pending work before marking it ready. Omit unused
optional groups. Use `--session THREAD_ID` and
`--project-root PATH` to specify the target explicitly.

The plan applies to the current session and ledger revision. Refresh it
after any Work change. A higher verified count, a new artifact or a
new passing test can allow a single recheck of the ready items when the model stops or its summary
is unclear. This includes a final standalone `[night:stop]` from the
model. A user stop or `anamnesis autopilot off` always takes precedence.
Use the exact standalone line `r3 승인 대기` or `r4 의존 대기` for a declared item if the summary needs to mention it. Other approval requests stop the check. A consumed or stale plan cannot schedule more work. Unknown
IDs, global approval gates, explicit stops, interruptions and exhausted
budgets cannot be bypassed. This check adds no polling.

Suggested instruction for the lead agent:

> Update the linked Work before your final reply. Record a new artifact
> as `artifact:build-42` or a successful test as `test:pass:run-42`, using
> the actual stable ID for each result. Reuse IDs for repeated results.
> Run `anamnesis autopilot plan` with independent active items, approval
> requests and dependency waits separated. Continue only authorized
> work. Stop for a decision that affects the whole Work.

## Continuation limits

The local watcher checks its private state every 30 seconds without model
requests. Stop checks the linked Work before asking the model to continue. Outside the plan check, a repeat
in the same turn requires an increase in verified requirements since the
previous hold and actionable work remaining. The total stays capped at
five holds per window (one minute to twelve hours). A final standalone
`[night:continue]` after that check can schedule an Orca handoff after
15 minutes. The watcher checks the original terminal, session and final
message again. It makes at most four attempts and never retries uncertain
delivery. Two consecutive rounds without a change to requirement status
or evidence end the watch. A decision affecting the whole Work or an interrupt stops continuation. New input stops it
except for an expected Orca notification or a recognized standalone progress
check such as “지금 어디까지 했어?” or “status?”. A progress check clears
a queued wake, preserves expiry and limits, and asks for a short update
before continuing the same Work. Mixed or unrecognized requests and
questions during delivery stop the guard. No other Work is selected.

When a Stop event is missing, the coordinator can also queue a handoff after
observing the same terminal move from working to done with a changed reply.
Outside the automatic or explicit plan check, it requires a standalone continuation marker or both new verified progress
and a direct Korean closing statement of intent to continue. A Korean report
ending with an explicit remaining task or a simple “계속 진행할까요?” can
also resume after one minute if requirement status or evidence changed
without a decrease in verified items. An unchanged report cannot repeat.
Outside the plan check, ambiguous replies, questions, stop signals,
approval requests, failed observations and
stale sessions do not trigger a new handoff. Other handoffs retain the 15-minute delay.
All paths share the same retry budget. With no hook history, the watcher
requires the matching handoff to be marked handled and the bound terminal to be working. Otherwise
an unacknowledged handoff ends the guard. If a requirement
is blocked, only already active or implemented siblings qualify for an
independence check. Global gates still stop the Work.

Before a hold or handoff, the Codex weekly window must be available and
all reported primary and secondary windows must have more than 30% left.
These checks limit extra turns. They cannot cap tokens within a running
turn, cancel an already sent message, recover a crash or guarantee completion.
Use autopilot off to disarm future checks. Stopping the watcher alone disables
delivery but does not remove the Stop hook. No Claude timers are changed.

See the [token speed checkpoint](HOOKS.md#token-speed-checkpoint) for
local sampling, extension thresholds and privacy details.

## Troubleshooting

- **No guard starts.** Check the target project, session link and open
  requirements. Run `anamnesis autopilot on --work WORK_ID` to see a
  missing link or another blocking condition. An explicit opt-out,
  interruption or expired guard requires manual reactivation.
- **Hook receipt is missing.** Check trust and `PostToolUse` registration
  in the active Codex home. Check again after a tool completes. The
  activity collector printed by `monitor --codex-hooks` serves a different purpose.
- **Watch is off.** Attach a hook-only guard with the explicit target as shown in [Start and monitor](#start-and-monitor). For an active
  terminal-bound guard, wait for the old heartbeat to expire and run
  `anamnesis autopilot watch --session THREAD_ID` from the original
  coordinator. This preserves the deadline and requires the original
  terminal identities. A pending or unacknowledged delivery also prevents
  reattachment. Guards created before 1.34 lack this binding.
- **Restarting a previously bound guard.** From the same coordinator,
  `autopilot on` can reuse the previous binding for the same account,
  root, session and Work after validating both terminals. If validation
  fails, verify the intended target and specify `--terminal TARGET_HANDLE`
  explicitly.
- **No follow-up arrives.** Check the stop reason, quota, deadline and
  current Work evidence. Review the [continuation limits](#continuation-limits)
  before rearming. Closing the monitor or watcher alone leaves hooks installed.

## Scoped waits and recovery

When another Work in the same project is waiting, check independence,
ownership and permission first. Record only active items you may continue.

~~~sh
anamnesis autopilot plan --ready r2 --external-approval deploy:r1 --external-waiting assets:r3
~~~

Copy the generated labels on separate lines in the report. Only exact labels
from the current plan are exempt from the wait check. A changed ledger
invalidates the plan. No other Work is started. Shared code, deployment and
dependency conflicts still require the lead's judgment.

Stop and Watch reserve the same item, status and evidence set once per
local ledger under the same user home. A conflicting item holds the batch.
Check the owner and record genuine new evidence before another attempt.
An uncertain delivery requires checking the terminal before continuing
manually. Do not delete claims to force a retry.

The installed Watch supervisor can restart its own crashed worker once
per ten minutes while the binding and deadline still match. Pending or
uncertain delivery prevents recovery. If the supervisor itself exits, check
the terminal and guard before restarting Watch. No model is called for
health checks. See the [design and limits](plans/autopilot-efficiency.md).

## When work resumes during a scheduled wake

If the same bound terminal starts working before Watch sends a reminder,
Watch discards the old reminder and plan. It tracks that running turn so
a quick completion is still visible. A changed answer alone cannot schedule
another reminder. Stop requests, approval gates, identity changes and
budget limits still take precedence. A progress question clears a queued
reminder without extending the deadline.

Watch retries failed status reads for a pending reminder after two and
four seconds. It never retries a send with an uncertain outcome. If the
terminal resumes after a delivery claim but before sending, Watch keeps
the claim and attempt count to prevent duplicate delivery.
The monitor shows the latest discarded reminder separately from a stopped
guard, with local Korean time. Older cancellation files provide only their
modification time. Check the linked Work and terminal before restoring
a previously cancelled guard.
