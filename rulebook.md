# rulebook

> Runtime input: the CLI parses this file to detect applicable fragments.
> `anamnesis init` selects matching fragments plus `base`; preview the selection with `init --dry-run` before installing. Later `apply`/`update` and `status` report new matches as suggestions rather than automatically installing them.

Each rule has:
- **Trigger**: a detection condition (file existence, dependency presence, etc.)
- **Suggest**: the fragment id to propose
- **Reason**: why this suggestion makes sense (shown by `anamnesis status`)

---

## Format

A rule block:

```
## <rule-id>
- trigger: <condition expression>
- suggest: fragments/<id>
- reason: <human-readable rationale>
```

Supported trigger expressions:

| Expression | Matches when |
|---|---|
| `package_json_has: <dep>` | `package.json` has `<dep>` in any `dependencies` section |
| `file_exists: <path>` | Path exists relative to the project root (literal path; no glob expansion) |
| `dir_exists: <path>` | Directory exists |
| `pyproject_has: <dep>` | `pyproject.toml` contains the literal substring `<dep>` |
| `any_yaml_contains: <string>` | Any `*.yaml`/`*.yml` in the project contains the string |
| `all: [<expr>, <expr>]` | All sub-expressions match |
| `any: [<expr>, <expr>]` | At least one sub-expression matches |

---

## Rules

<!-- Parsed by cli/src/core/rulebook.ts; keep rule IDs unique. -->

## prisma
- trigger: `any: [package_json_has: "@prisma/client", file_exists: prisma/schema.prisma]`
- suggest: fragments/prisma
- reason: Prisma schema drift is a frequent source of deploy failures; dedicated validation hook recommended.

## k8s
- trigger: `dir_exists: k8s`
- suggest: fragments/k8s
- reason: Kubernetes manifests benefit from YAML linting and post-apply verification hooks. Trigger limited to projects with a `k8s/` directory — `apiVersion:` alone is too loose (Grafana provisioning, etc. also use it).

## nestjs
- trigger: `package_json_has: "@nestjs/core"`
- suggest: fragments/nestjs
- reason: NestJS conventions (module/service/controller layering) are worth codifying for the agent.

## nextjs
- trigger: `package_json_has: next`
- suggest: fragments/nextjs
- reason: App-router vs pages-router conventions + build/lint automation worth capturing.

## fastapi
- trigger: `pyproject_has: fastapi`
- suggest: fragments/fastapi
- reason: Pydantic schemas + dependency injection patterns are reusable across projects.

## python-uv
- trigger: `file_exists: uv.lock`
- suggest: fragments/python-uv
- reason: `uv` workflow differs from pip/poetry; agent should prefer `uv run` / `uv sync`.

## docker-compose
- trigger: `any: [file_exists: docker-compose.yml, file_exists: compose.yaml]`
- suggest: fragments/docker-compose
- reason: Standard up/down/logs helpers + healthcheck conventions.

## rails
- trigger: `all: [file_exists: Gemfile, file_exists: config/application.rb]`
- suggest: fragments/rails
- reason: Rails projects need migration, credentials, Active Record, job, and bin/rails verification conventions captured for agents.

## django
- trigger: `any: [pyproject_has: django, file_exists: manage.py]`
- suggest: fragments/django
- reason: Django projects need app boundary, settings, migration, ORM/queryset, and manage.py verification conventions captured.

## go
- trigger: `file_exists: go.mod`
- suggest: fragments/go
- reason: Go modules benefit from context propagation, package boundary, error handling, goroutine, and go test conventions.

## rust
- trigger: `file_exists: Cargo.toml`
- suggest: fragments/rust
- reason: Cargo projects benefit from ownership, Result/error, feature flag, async runtime, clippy, and cargo verification conventions.

## sveltekit
- trigger: `package_json_has: "@sveltejs/kit"`
- suggest: fragments/sveltekit
- reason: SvelteKit apps need filesystem routing, load/action, server-only module, env exposure, and adapter runtime conventions.

## remix
- trigger: `any: [package_json_has: "@remix-run/node", package_json_has: "@remix-run/react"]`
- suggest: fragments/remix
- reason: Remix apps need route module, loader/action, session, boundary, and server/client separation conventions.

## nuxt
- trigger: `package_json_has: nuxt`
- suggest: fragments/nuxt
- reason: Nuxt apps need pages/server route, composable, runtimeConfig, Nitro preset, and plugin conventions.
