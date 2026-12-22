# Monorepo guide

How to apply anamnesis to a monorepo (multiple apps under one repo).

Available since **v0.2**. `init --monorepo` can detect common workspace
layouts and generate a multi-scope Agentfile; hand-editing remains useful
for unusual repo shapes or explicit fragment overrides.

---

## Concepts

A **scope** is a sub-project within the repository. Each scope has its
own `path`, `tools`, and `fragments` list, with optional inheritance
from a parent scope via `extends`.

```yaml
project:
  scopes:
    - path: .                        # root scope
    - path: apps/api
      extends: .                     # inherit root tools + fragments
      overrides:
        fragments_add: [{...}]       # add to inherited list
        fragments_remove: [...]      # drop by id
        tools: [...]                 # replace inherited tools list
```

### What gets per-scope vs project-wide

| Capability | Behavior |
|---|---|
| `project_memory` (AGENTS.md region + Claude entrypoint) | Scope-local: writes to `<scope>/AGENTS.md`; Claude Code also gets `<scope>/CLAUDE.md` pointing at that scope memory |
| `ontology` (slice file) | Scope-local: writes to `<scope>/.anamnesis/ontology/<id>.yaml`; bootstrap facts write beside the static slice as `<id>.bootstrap.yaml` |
| `executable_hook` | **Project-root only** for native/bridge files — Claude Code's `settings.json` and git hooks are root concerns |
| `skill` | Native/fallback files such as `.claude/skills/`, `.codex/skills/`, and `.cursor/rules/` are project-root; Codex AGENTS fallback can be scope-local |
| `slash_command` | Native/fallback files such as `.claude/commands/` and `.cursor/rules/` are project-root; Codex AGENTS fallback can be scope-local |
| `task_harness` | Project-root retrieval target: writes `.anamnesis/task-harnesses/<name>.yaml`; scope-specific applicability belongs in the harness body until scoped matching exists |

Implication: scopes are most useful for **per-app guidance and ontology**.
Native hook/skill/command surfaces stay repo-wide when the underlying tool
requires root files, while AGENTS.md-based fallbacks can still carry
scope-local command or skill intent.

---

## Step-by-step: applying to a monorepo

### Example layout

```
my-monorepo/
├── apps/
│   ├── api/             # FastAPI backend
│   ├── web/             # Next.js frontend
│   └── worker/          # Python worker (uv)
├── packages/
│   └── shared/          # shared TypeScript lib (no special fragment)
├── docker-compose.yml   # at root
└── package.json         # at root (monorepo manifest)
```

### 1. First init at the root

```bash
cd my-monorepo
anamnesis init --monorepo --tools all --allow-exec-adapters --dry-run
anamnesis init --monorepo --tools all --allow-exec-adapters
```

Anamnesis detects common `apps/*`, `packages/*`, and workspace layouts and
selects matching fragments through the rulebook. Review the preview before
installation. Run `init` only once; if an Agentfile already exists, edit its
scopes and use `apply` instead.

### 2. Review or hand-edit `Agentfile` scopes

If `init --monorepo` detected the layout, review the generated scopes.
For unusual layouts, open the generated `Agentfile` and rewrite as
multi-scope:

```yaml
version: 2
project:
  name: my-monorepo
  scopes:
    - path: .
    - path: apps/api
      extends: .
      overrides:
        fragments_add:
          - { id: fastapi, version: 1 }
          - { id: python-uv, version: 1 }
    - path: apps/web
      extends: .
      overrides:
        fragments_add:
          - { id: nextjs, version: 2 }
    - path: apps/worker
      extends: .
      overrides:
        fragments_add:
          - { id: python-uv, version: 1 }
        fragments_remove: []   # nothing to drop here
tools:
  - claude-code
  - codex
  - cursor
fragments:
  - { id: base, version: 38 }
  - { id: docker-compose, version: 1 }
```

Notes:
- The top-level `fragments` is the **root scope's** fragment list. Each
  sub-scope inherits via `extends: .` and adds its own.
- The versions above match the 1.39.0 library. Use the versions that
  `init --monorepo --dry-run` or `status` reports for your install.
- `base` always lives at root (it's auto-included regardless).
- Fragments shared by all apps go in root + `extends`. Fragments
  specific to one app go in that scope's `fragments_add`.

### 3. Preview

```bash
anamnesis apply --dry-run --allow-exec-adapters
```

Expected output:

```
  mode       preview
  fragments  base, docker-compose
  changes    create=N update=0 noop=0 blocked=0 user-modified=0
```

The `fragments` line lists the root scope only. The change count covers every
scope. Right after `init`, most entries count as `noop`.

What gets created:

| Path | Source |
|---|---|
| `AGENTS.md` (root) | `anamnesis-base` + `docker-compose` regions |
| `apps/api/AGENTS.md` | `anamnesis-base` + `docker-compose` (both inherited) + `fastapi` + `python-uv` regions |
| `apps/web/AGENTS.md` | `anamnesis-base` + `docker-compose` + `nextjs` regions |
| `apps/worker/AGENTS.md` | `anamnesis-base` + `docker-compose` + `python-uv` regions |
| `.anamnesis/ontology/{base,docker-compose}.yaml` | root ontology |
| `apps/api/.anamnesis/ontology/{base,docker-compose,fastapi,python-uv}.yaml` | per-scope, inherited slices included |
| `apps/web/.anamnesis/ontology/{base,docker-compose,nextjs}.yaml` | per-scope, inherited slices included |
| `apps/api/.anamnesis/ontology/fastapi.bootstrap.yaml` | per-scope deterministic facts if bootstrap applies |
| `apps/web/.anamnesis/ontology/nextjs.bootstrap.yaml` | per-scope deterministic facts if bootstrap applies |
| `.claude/hooks/*` | repo-wide (root only, regardless of scope) |
| `.claude/commands/load-context.md` | repo-wide |
| `.codex/hooks.json` + `.anamnesis/codex-native-hooks/*.mjs` | repo-wide Codex native lifecycle hooks |
| `.codex/skills/*/SKILL.md` | repo-wide Codex native project skills |

The generated root and scope-local `CLAUDE.md` entrypoints point to their
corresponding `AGENTS.md` files. Inspect both levels when verifying cumulative
root and application guidance in Claude Code.

### 4. Apply

```bash
anamnesis apply --allow-exec-adapters
```

---

## Verification

- `anamnesis status` reports installed fragments + drift across the whole
  project, grouped per scope for multi-scope Agentfiles.
- `anamnesis doctor` reports missing fragments, drift, update warnings,
  and adapter registration issues across the project.
- `cat apps/api/AGENTS.md` should show the inherited + scope-specific
  regions.
- `find . -path '*/.anamnesis/ontology/*.yaml'` lists all ontology
  slices available to Claude Code and Codex SessionStart context discovery.
  Compact mode injects summaries and source pointers, not every full slice.

---

## Common pitfalls

### Don't put per-scope hooks in sub-scope `.claude/hooks/`

Anamnesis registers native hooks in the managed project root
`.claude/settings.json`. A manually added `apps/api/.claude/hooks/` file is not
automatically registered by anamnesis. Keep executable adapter files root-wide.

### Don't list root-wide fragments in sub-scopes

If `base` is in `fragments` at the top level, sub-scopes that `extends: .`
already see it. Adding `base` again in `fragments_add` works (de-duped)
but is redundant.

### `extends` only inherits the parent scope at resolution time

Multiple inheritance levels work (a → b → c via extends chain), but
cycles are rejected when a command resolves the scopes.

### Don't run `init` twice in a monorepo

`init` errors out if `Agentfile` already exists. For sub-app changes,
edit the Agentfile manually and run `apply`.

---

## Roadmap touchpoints

See [ROADMAP.md](ROADMAP.md) for current monorepo plans. Ontology drift
reports already ship in `status` and `doctor`.
