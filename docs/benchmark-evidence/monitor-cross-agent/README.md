# Monitor: time to read Codex activity

`anamnesis monitor` reads the Codex database, the ends of the Codex logs and
the jobs of the Codex plugin on each refresh, every five seconds. This
measurement checks that this part does not slow the monitor. No model was
called.

With two running plugin jobs, a refresh takes about 83 ms (p50). Without a
running job it takes about 7 ms.

## Setup

| Item | Value |
| --- | --- |
| Time | 2026-12-22 19:29 KST (end of the run) |
| Code | `2231db63a7f3b5a7b03953e40563011cca6a9b7d` in [PR #99](https://github.com/MCprotein/anamnesis/pull/99), before its release |
| Machine | Apple M5 Pro, 18 cores, 64 GiB, Darwin 25.5.0 |
| Tools | Node 26.14.0, sqlite3 3.51.0 |
| Fixture | 56 threads of the last six hours with logs of about 400 KiB, 4,000 older threads, 36 plugin jobs |
| Real data | The local folders of one machine: 55 threads, 35 jobs, 21 rows, no running job |
| Samples | 10 new processes for each case. Each one has a first refresh and 5 later ones. |

The time covers `codexRecords` and `codexActivity`. A running job of the
fixture has a real process, so the monitor checks its start with `ps`.

## Results

Times are in ms. "Busy" adds 36 processes that use the CPU without a pause.

| Case | First p50 / p95 | Later p50 / p95 / max |
| --- | ---: | ---: |
| Fixture, no running job | 25.0 / 35.0 | 7.0 / 10.9 / 14.1 |
| Fixture, 1 running job | 25.5 / 33.5 | 7.9 / 9.9 / 46.9 |
| Fixture, 2 running jobs | 96.6 / 132.6 | 82.6 / 120.3 / 136.7 |
| Real data | 47.3 / 65.9 | 7.3 / 9.9 / 11.5 |
| Busy: fixture, no running job | 38.5 / 71.8 | 17.4 / 27.2 / 27.9 |
| Busy: fixture, 1 running job | 57.1 / 148.4 | 28.6 / 44.8 / 46.6 |
| Busy: fixture, 2 running jobs | 113.6 / 116.6 | 97.6 / 132.3 / 279.9 |
| Busy: real data | 64.6 / 149.7 | 20.6 / 30.0 / 33.8 |

- **Two running jobs cost about 75 ms more.** In a separate check, `ps` took
  about 3 ms for one process ID and 81 to 86 ms for two.
- **The first refresh is slower** because it reads the log ends. Later ones
  read only the logs that changed.
- **A busy machine is slower.** The slowest later refresh took 279.9 ms.
- The wait for `ps` and `sqlite3` does not block the screen. Only the build
  step does. It took at most 3.6 ms in a later refresh.

## Decision

The `ps` call stays as it is. The refresh interval is five seconds, and the
call has a limit of one second. After that limit, a quiet job is shown as
`작업중 추정`.

## Check of `codex exec` in another folder

Measured on 2026-12-27 02:15 KST on the same machine (macOS), with the change
that finds the Claude Code session of a `codex exec`, based on 1.40.3. The load
average was 7.6. The running `codex exec` was real, but it used an empty
`CODEX_HOME` and a local server that never answers, so no model was called.
Times are in ms, from one process with 20 later refreshes for each case.

| Case | First | Later p50 / max |
| --- | ---: | ---: |
| Real data, 6 `exec` threads, none running | 164.3 | 55.0 / 60.3 |
| 1 `exec` thread, running and linked | 57.8 | 53.9 / 73.1 |
| No Codex database | 7.1 | 6.4 / 7.2 |

A later refresh takes almost 50 ms more than before, because `ps` now lists all
processes each time. It starts after the database is read, so that it does not
run without recent threads. When both ran at the same time (02:07 KST), the p50
was 46.7 and 47.0 ms. An earlier version ran `ps` only for a new turn and took
7.3 ms (p50). It was replaced, because it could not see that a new process
resumed an old thread. The wait does not block the screen, and the interval
stays five seconds. Linux and a busy machine were not measured. The script was
temporary and is not in this folder.

A separate run compared the shell calls in the transcripts with the 33 `exec`
threads of the last five days on this machine. 8 matched one session and none
matched two. An earlier version accepted more forms of commands and matched 25,
but it also took text such as a commit message for a call. The other threads
need a monitor that is open while they run.

## Earlier attempts

Four refreshes of an earlier version on real data took 149 to 243 ms to read,
with a load average of about 24 shortly after. A repeat took 85 to 93 ms.
These two runs led to the check of `ps` above. Their raw output was not kept,
so they are not in `results.json`.

A full run at `a63f6bc` of PR #99, before the last fixes, gave 7.0, 8.6 and 88.3 ms for
0, 1 and 2 running jobs (later p50), with a load average of 25 to 34. This run
replaced its raw output, which stays in the commits of PR #99.

Small fixes to the states followed this run in the same PR. They were not
measured.

## Limits

- The machine was in use. The load average was 11.5 to 16 without the busy
  processes, so the times of an idle machine can be lower.
- The logs of the fixture do not change between refreshes. A log that changes
  is read again, up to 256 KiB.
- p95 of a first refresh comes from 10 samples, so it is the slowest one.
- The real data had no running job, so only the fixture shows that cost.
- Only macOS was measured. `ps` on Linux can behave in another way.
- Orca, Git and Claude Code reads of the same refresh are not included.

## Run it again

```sh
npx tsx docs/benchmark-evidence/monitor-cross-agent/run.mts
```

Add `--real` to include the local Codex and Claude Code folders. The script
then keeps only counts and times, without paths, names or IDs. It overwrites
`results.json`.

[Script](run.mts) · [Raw results](results.json) · [Monitor guide](../../MONITOR.md)
