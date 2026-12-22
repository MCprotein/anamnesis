# Monitor: time to read Codex activity

`anamnesis monitor` reads the Codex database, the ends of the Codex logs and
the jobs of the Codex plugin on each refresh, every five seconds. This
measurement checks that this part does not slow the monitor. No model was
called.

With two running plugin jobs, a refresh takes about 88 ms (p50). Without a
running job it takes about 7 ms.

## Setup

| Item | Value |
| --- | --- |
| Time | 2026-12-22 19:25 KST (end of the run) |
| Code | `a63f6bc97ac3982bcc786b348c5e0911dc5ae018`, before its release |
| Machine | Apple M5 Pro, 18 cores, 64 GiB, Darwin 25.5.0 |
| Tools | Node 26.14.0, sqlite3 3.51.0 |
| Fixture | 56 threads of the last six hours with logs of about 400 KiB, 4,000 older threads, 36 plugin jobs |
| Real data | The local folders of one machine: 56 threads, 36 jobs, 21 rows, 0 or 1 running job |
| Samples | 10 new processes for each case. Each one has a first refresh and 5 later ones. |

The time covers `codexRecords` and `codexActivity`. A running job of the
fixture has a real process, so the monitor checks its start with `ps`.

## Results

Times are in ms. "Busy" adds 36 processes that use the CPU without a pause.

| Case | First p50 / p95 | Later p50 / p95 / max |
| --- | ---: | ---: |
| Fixture, no running job | 27.3 / 48.7 | 7.0 / 10.0 / 15.3 |
| Fixture, 1 running job | 26.1 / 35.4 | 8.6 / 15.2 / 32.0 |
| Fixture, 2 running jobs | 100.2 / 116.9 | 88.3 / 146.3 / 166.7 |
| Real data | 53.2 / 70.0 | 9.6 / 13.8 / 20.4 |
| Busy: fixture, no running job | 48.9 / 105.1 | 22.8 / 28.9 / 32.0 |
| Busy: fixture, 1 running job | 77.0 / 287.8 | 32.6 / 53.1 / 87.4 |
| Busy: fixture, 2 running jobs | 142.7 / 289.8 | 120.5 / 251.3 / 353.9 |
| Busy: real data | 169.9 / 215.6 | 21.8 / 39.5 / 55.1 |

- **Two running jobs cost about 80 ms more.** In a separate check, `ps` took
  about 3 ms for one process ID and 81 to 86 ms for two.
- **The first refresh is slower** because it reads the log ends. Later ones
  read only the logs that changed.
- **A busy machine is slower.** The slowest later refresh took 353.9 ms.
- The wait for `ps` and `sqlite3` does not block the screen. Only the build
  step does. It took at most 8.7 ms in a later refresh.

## Decision

The `ps` call stays as it is. The refresh interval is five seconds, and the
call has a limit of one second. After that limit, a quiet job is shown as
`작업중 추정`.

## Earlier attempts

Four refreshes of an earlier version on real data took 149 to 243 ms to read,
with a load average of about 24 shortly after. A repeat took 85 to 93 ms.
These two runs led to the check of `ps` above. Their raw output was not kept,
so they are not in `results.json`.

## Limits

- The machine was in use. The load average was 25 to 34 even without the busy
  processes, so the times of an idle machine can be lower.
- The logs of the fixture do not change between refreshes. A log that changes
  is read again, up to 256 KiB.
- p95 of a first refresh comes from 10 samples, so it is the slowest one.
- The number of running jobs in the real data changed during the run.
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
