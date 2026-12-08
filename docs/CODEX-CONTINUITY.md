# Codex continuity boundaries

Codex native `UserPromptSubmit.turn_id` identifies the active turn, not an
individual message. Several steering messages can arrive within one turn.
Anamnesis therefore creates a random local capture token for each Codex delivery,
while retaining the original session/turn identity for cursor reconciliation and
tool accounting. See the [official hook contract](https://learn.chatgpt.com/docs/hooks).

Capture tokens locate staged bytes; they do not establish user authority, select
a Work, classify a request, authorize a lifecycle change, or satisfy completion.
The agent must explicitly classify each delivery and use the existing source,
expected revision, contract hash and ledger-head checks when changing a Work.
A side question is not a new objective. Cancellation of an action is not an
automatic cancellation of a Work. Late tool results do not supersede newer user
instructions.

The documented Codex payload has no distinct message-delivery ID, so identical
transport retries cannot be distinguished from repeated identical user messages.
They receive separate captures; hooks do not automatically allocate them or
advance canonical Work progress. Retrying resolution with the same capture token
is idempotent. Claude's stable `prompt_id` and existing strict terminal receipt behavior are
unchanged; terminal hooks do not silently reinterpret a resolved prompt. A discarded receipt keeps
no prompt body or digest. Existing budgets and GC bound unresolved stage bodies,
not all retained outcomes.

With bounded capture enabled, normal init/apply plans two exclusions in
`.anamnesis/.gitignore`: `/work-prompt-stage/` and `/work-inputs/`. Preview is
read-only. Existing user content is preserved; tracked raw data, unsafe paths and
ownership conflicts fail closed. A linked worktree may use already-protected
primary storage, but cannot silently repair another checkout's files. Privacy
verification requires the effective Git rule to end in a literal directory
component, with or without a trailing slash. Ambiguous glob-only coverage fails
closed; normal init/apply supplies exact directory rules, and a literal exclusion
of the parent directory also works.

Compaction recovery restores the exact session-selected, already allocated Work
contract and its source pointers. It does not allocate unresolved captures,
infer ownership, or replace Codex's conversation compaction. No claim is made
that unallocated prompt classification survives every compaction boundary.

Tool replay accounting is bounded by a 64-entry recent-boundary window; it is not
an unbounded exactly-once event log. Tool events supply activity evidence, not
proof of completion. A real completion still needs explicit requirements and
validated evidence.

The local Work lock currently requires process-start identity inspection. A
sandbox that denies the necessary `ps` call can prevent Work mutations. The lock
fails closed rather than weakening ownership checks. Full-access integration
results must not be generalized to that sandbox configuration.

These changes do not tune Astra reasoning levels, enable async execution or
experimental context management, or control provider prompt caching. Existing
project adapters require normal explicit apply with `--allow-exec-adapters`;
upgrading the CLI alone does not update generated files.

The [v1.23.5 targeted integration report](benchmark-evidence/codex-continuity-v1.23.5/README.md)
contains the frozen eight-run results, reproducible account-based runner, failure
history, measured overhead and remaining validation limits.

Native compact recovery also requires the explicitly selected cursor to retain
the exact native session reference. Normal onboarding must advertise both the
derived cursor ID and native session reference; the reference is a routing
locator, not permission to allocate Work or perform writes. An existing unbound
cursor requires explicit selection to establish that reference. Conflicting
nonnull bindings must fail closed. The earlier eight-run benchmark did not meet
this binding condition and is not evidence of native Work context injection.

### Concurrent lock recovery

Dead-owner reclamation uses an exclusive claim for the observed owner nonce,
then checks the original open directory and owner-file identities after proving
that owner dead. This excludes cooperating reclaimers of that same owner and
prevents a stale observer from removing a replacement owner's lock. Unknown
process identity and unsafe records remain unavailable; acquisition deadlines
are unchanged. If a reclaimer crashes while holding its claim, later automatic
reclamation for that nonce fails closed. Do not blindly delete a claim or mix
old and upgraded processes writing the same Work state during recovery.

### Native hook command root

Each `.codex/hooks.json` command that anamnesis registers runs
`node "$root/<prefix>.anamnesis/codex-native-hooks/<wrapper>.mjs"`, where `$root`
is `git rev-parse --show-toplevel` in the hook process folder, or that folder
when Git fails. `<prefix>` is the project folder below the Git root when
`init`/`apply` runs (from `git rev-parse --show-prefix`), and is empty when the
project is the Git root. An empty prefix gives the same command as before, so
those hooks keep their Codex trust. A project folder below the Git root whose
path has `'`, `"`, `$`, `` ` ``, `\`, or a control character stops
`init`/`apply`, because the path is written into a quoted shell command.

An installed wrapper uses the folder above `.anamnesis/codex-native-hooks/`
(with symlinks resolved) as its project folder. It reads ontology, handoff, the
Agentfile, and the session cursor there, runs the local CLI there, and gives
that folder to shell hooks as `CLAUDE_PROJECT_DIR`/`CODEX_PROJECT_DIR`. The
payload `cwd` does not select data: a session in a sub-folder gets the
project's context, and a tool hook whose working folder is another repository
does not read or write that repository. The CLI still resolves the Work state
folder from the Git primary worktree, so linked worktrees share one Work state.
The bridge resolves symlinks in the folder of a payload target, then gives a target inside
the project as a project-relative path and any other target as an absolute
path. Node resolves symlinks in the wrapper path, so a `.anamnesis` folder that
is a symlink makes its target's parent the project folder. A wrapper that runs from another
location, such as a source checkout, falls back to the payload `cwd`.

Codex behavior checked in the Codex source (codex-cli 0.172.0):

- Codex finds the project root as the nearest folder above the session folder
  that holds `.git`. It reads `.codex/` only from that root down to the session
  folder, and only for a trusted project. A parent repository's
  `.codex/hooks.json` is not read in a submodule or a nested repository, so its
  command cannot run the nested repository's wrapper.
- A local command hook runs in the session folder. For tool hooks, the payload
  `cwd` can be the tool's working folder; the process folder does not change.
  Codex gives project hooks no project folder variable.
- In a linked worktree, Codex reads the hooks of the main checkout. The command
  then runs the worktree's wrapper, which matches the worktree's data.
- Codex trust covers the hook declaration (event, matcher, command, and
  options), not the wrapper file. A pull, a branch switch, or a worktree of
  another branch can change the wrapper without a new trust prompt. A check
  stored in the same checkout cannot detect this, so anamnesis does not add one.

An absolute path in the command was rejected: `.codex/hooks.json` is often
committed, so the path would leak a local folder name and break in other
clones and after a move. `anamnesis doctor` reports a command whose prefix no
longer matches the project folder; run `anamnesis apply --allow-exec-adapters`
to refresh it.
