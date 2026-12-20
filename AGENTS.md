# anamnesis (this repo)

This repository **is** anamnesis — the AI coding agent config lifecycle manager. It is also dogfooded on itself (see the auto-managed region below).

## Repo layout

- `cli/src/` — TypeScript CLI source (commands, core primitives, adapters)
- `cli/src/core/` — engine: `agentfile`, `manifest`, `regions`, `fragments`, `triggers`, `rulebook`, `applier`, `render`
- `cli/src/adapters/claude-code/` — Claude Code capability renderers; sibling `codex/` and `cursor/` adapters
- `cli/src/commands/` — setup, apply/update, context, Work, diagnostics and benchmark commands
- `base/` — always-installed fragment (six capability types)
- `fragments/` — stack-specific fragments; catalog in `fragments/README.md`
- `rulebook.md` — auto-detection rules → fragment suggestions
- `docs/DESIGN.md` — full architecture
- `specs/agentfile.md` — Agentfile v1 schema

## Working on this repo

- Run tests: `npm test` (vitest)
- Type-check: `npm run typecheck`
- Lint: `npm run lint` (Biome); auto-fix with `npm run lint:fix`
- Local CLI: `npx tsx cli/src/index.ts <cmd>` (skips build)
- Build for distribution: `npm run build` → `cli/dist/`

## Release operations

Agents must not rely on memory or manual release checklists for this repo.
Normal releases must use the repo release runner:

1. `npm run release:prepare -- --version X.Y.Z`
2. `npm run release:publish -- --version X.Y.Z --push --cleanup-branch`
3. `npm run release:verify -- --version X.Y.Z`

Do not hand-run `npm publish`, hand-create GitHub Releases, or hand-create /
push release tags during the normal path. The only exception is the documented
incident recovery path in `docs/RELEASING.md`.

## Conventions

- Tests are co-located (`*.test.ts` next to the implementation).
- New core changes need tests + a CHANGELOG entry.
- New fragments need a rulebook rule and (ideally) a sanitized-fixture dry-run.
- Korean or English commit messages both fine; commits stay focused.
- See [CONTRIBUTING.md](CONTRIBUTING.md) for fragment authoring details.

## Status

Current release state is tracked in `package.json`, `CHANGELOG.md`, and
`docs/ROADMAP.md`. Verify public availability with `npm run release:status`
and `npm run release:verify -- --version <version>`.

---

<!-- anamnesis:region id=anamnesis-base fragment=base@37 -->
## anamnesis baseline

- 관리 구역은 직접 수정하지 않는다. `anamnesis apply --dry-run` 검토 후 `anamnesis apply`. 실행 어댑터 갱신에는 `--allow-exec-adapters`가 필요하다.

### Session start: handoff

- 매 세션 시작 시 `.anamnesis/ontology/*.yaml`, `system_graph.yaml`(있을 경우), `.anamnesis/handoff/active.md`(있으면)를 확인한다. Claude Code·Codex에서 이미 완료된 native startup 탐색은 재실행하지 않음. Cursor나 훅 미설치 시 직접 확인한다.
- 필수 온톨로지·active handoff 확인은 유지함. Current focus / Active tasks가 가리키는 필요한 warm archive만 읽는다. Recently completed, closed, cold/deprecated archive, superseded 제외. frontmatter와 Goal / Done / In flight / Decisions / Open questions / Next steps를 참고한다.
- git log나 파일로 이미 완료됐음이 명확하면 stale handoff 를 별도 확인 없이 무시한다. 재개·폐기 경계가 불명확하면 사용자에게 확인한다.
- 읽기·수정 작업 모두 필요한 원문 경로가 명확하면 불필요한 사전 목록 탐색 없이 첫 호출에 독립적인 확인과 원문 읽기를 묶는다. 이번 세션에서 확인한 변경 없는 원문은 다시 읽지 않는다. 경로만 주어졌다고 근거가 충분한 것은 아님.
- 근거가 없거나 불명확·오래됨·불충분하면 `anamnesis context query "<검색어>"` 후 source_path / stable_ref 원문을 읽는다. 요약·포인터는 근거가 아니다. 근거 부족이 이미 명확하면 query 를 서로 독립적인 초기 확인과 같은 호출에 묶음. 수정 작업이라는 이유만으로 query 를 강제하지 않음. 읽기 실패는 알린다.
- 과거 인계와 보조 점검은 현재 요청의 권한이나 범위를 넓히지 않음. 확인 뒤 원작업을 계속한다.
- `anamnesis checkpoint` 로 시작하는 hook 주입이 점검 보고를 요청하면, 그 보고는 사용자가 켠 점검의 결과이며 알림 응답이 아님. 알림에 한 줄로 답하라는 규칙은 이 보고에만 적용하지 않음. 점검 항목마다 확인한 내용과 조치를 쓰고, 다른 사용자 규칙은 그대로 따를 것.
- `/load-context`는 맥락 요약, `/handoff-prepare`는 도구 전환·한도 임박 시 인계용이다. 단독 요청이면 결과 제공 후 멈춘다. Stop reminder 자체는 handoff 작성 요청이 아니므로 인계 파일을 자동 생성·수정하지 않는다.
- init 시 anamnesis-init으로 문서 처리 방식을 확인하고, diagnose 후 문서의 의미상 노후 여부는 doc-freshness-review로 검토한다.
<!-- /anamnesis:region -->

<!-- anamnesis:region id=codex-cmd-load-context fragment=base@36 -->
### Command: `/load-context`

When the user invokes `/load-context` or asks for "load-context", read the procedure.
**Declared side effects:** `read-only`.

Project-root manual: `.anamnesis/codex-instructions/file-AGENTS.md/codex-cmd-load-context.md`.
Read only on invocation. Follow standalone or auxiliary continuation rules.
<!-- /anamnesis:region -->

<!-- anamnesis:region id=codex-cmd-handoff-prepare fragment=base@36 -->
### Command: `/handoff-prepare`

When the user invokes `/handoff-prepare` or asks for "handoff-prepare", read the procedure.
**Declared side effects:** `local-write`.

Project-root manual: `.anamnesis/codex-instructions/file-AGENTS.md/codex-cmd-handoff-prepare.md`.
Read only on invocation. Follow standalone or auxiliary continuation rules.
<!-- /anamnesis:region -->

<!-- anamnesis:region id=codex-skill-load-context fragment=base@36 -->
### Skill: `load-context`

When the user asks for "load-context" or the situation matches this procedure, prefer `.codex/skills/load-context/SKILL.md` if available.
**Declared side effects:** `read-only`.

Project-root manual: `.anamnesis/codex-instructions/file-AGENTS.md/codex-skill-load-context.md`.
Read on match or missing relevant context, not routine startup. Follow continuation rules.
<!-- /anamnesis:region -->

<!-- anamnesis:region id=codex-skill-ontology-enrich fragment=base@36 -->
### Skill: `ontology-enrich`

When the user asks for "ontology-enrich" or the situation matches this procedure, prefer `.codex/skills/ontology-enrich/SKILL.md` if available.
**Declared side effects:** `local-write`.

Project-root manual: `.anamnesis/codex-instructions/file-AGENTS.md/codex-skill-ontology-enrich.md`.
Read on match or missing relevant context, not routine startup. Follow continuation rules.
<!-- /anamnesis:region -->

<!-- anamnesis:region id=codex-hook-inject-ontology fragment=base@36 -->
### base hook: `inject-ontology.sh`

**When:** `SessionStart`
**Codex native path:** if enabled, `.anamnesis/codex-native-hooks/session-start.mjs` in `.codex/hooks.json`.
**Declared side effects:** `read-only`.

Project-root manual: `.anamnesis/codex-instructions/file-AGENTS.md/codex-hook-inject-ontology.md`.
Inspect on request. Otherwise read only at its declared trigger if this handler lacks native support. Check per handler, not per event. Silent native success is possible. Never replay or preload.
<!-- /anamnesis:region -->

<!-- anamnesis:region id=codex-hook-inject-handoff fragment=base@36 -->
### base hook: `inject-handoff.sh`

**When:** `SessionStart`
**Codex native path:** if enabled, `.anamnesis/codex-native-hooks/session-start.mjs` in `.codex/hooks.json`.
**Declared side effects:** `read-only`.

Project-root manual: `.anamnesis/codex-instructions/file-AGENTS.md/codex-hook-inject-handoff.md`.
Inspect on request. Otherwise read only at its declared trigger if this handler lacks native support. Check per handler, not per event. Silent native success is possible. Never replay or preload.
<!-- /anamnesis:region -->

<!-- anamnesis:region id=codex-hook-remind-uncommitted fragment=base@36 -->
### base hook: `remind-uncommitted.sh`

**When:** `PostToolUse:Edit`
**Codex native path:** if enabled, `PostToolUse:Edit|Write|apply_patch` in `.codex/hooks.json`.
**Declared side effects:** `local-write`, `repo-external-write`.

Project-root manual: `.anamnesis/codex-instructions/file-AGENTS.md/codex-hook-remind-uncommitted.md`.
Inspect on request. Otherwise read only at its declared trigger if this handler lacks native support. Check per handler, not per event. Silent native success is possible. Never replay or preload.
<!-- /anamnesis:region -->

<!-- anamnesis:region id=codex-hook-handoff-reminder fragment=base@36 -->
### base hook: `handoff-reminder.sh`

**When:** `Stop`
**Codex native path:** if enabled, `Stop` in `.codex/hooks.json`.
**Declared side effects:** `local-write`, `repo-external-write`.

Project-root manual: `.anamnesis/codex-instructions/file-AGENTS.md/codex-hook-handoff-reminder.md`.
Inspect on request. Otherwise read only at its declared trigger if this handler lacks native support. Check per handler, not per event. Silent native success is possible. Never replay or preload.
<!-- /anamnesis:region -->

<!-- anamnesis:region id=codex-skill-anamnesis-init fragment=base@36 -->
### Skill: `anamnesis-init`

When the user asks for "anamnesis-init" or the situation matches this procedure, prefer `.codex/skills/anamnesis-init/SKILL.md` if available.
**Declared side effects:** `local-write`.

Project-root manual: `.anamnesis/codex-instructions/file-AGENTS.md/codex-skill-anamnesis-init.md`.
Read on match or missing relevant context, not routine startup. Follow continuation rules.
<!-- /anamnesis:region -->

<!-- anamnesis:region id=codex-skill-doc-freshness-review fragment=base@36 -->
### Skill: `doc-freshness-review`

When the user asks for "doc-freshness-review" or the situation matches this procedure, prefer `.codex/skills/doc-freshness-review/SKILL.md` if available.
**Declared side effects:** `read-only`.

Project-root manual: `.anamnesis/codex-instructions/file-AGENTS.md/codex-skill-doc-freshness-review.md`.
Read on match or missing relevant context, not routine startup. Follow continuation rules.
<!-- /anamnesis:region -->

<!-- anamnesis:region id=codex-hook-work-briefing fragment=base@36 -->
### base hook: `work-briefing.sh`

**When:** `UserPromptSubmit`
**Codex native path:** if enabled, `UserPromptSubmit` in `.codex/hooks.json`.
**Declared side effects:** `local-write`.
**Intent:** native adapters invoke this only with the documented hook payload. When that transport is unavailable, do not synthesize session or turn IDs; use `anamnesis work brief` explicitly at a safe boundary instead.

Project-root manual: `.anamnesis/codex-instructions/file-AGENTS.md/codex-hook-work-briefing.md`.
Inspect on request. Otherwise read only at its declared trigger if this handler lacks native support. Check per handler, not per event. Silent native success is possible. Never replay or preload.
<!-- /anamnesis:region -->

<!-- anamnesis:region id=codex-hook-work-post-tool-use fragment=base@36 -->
### base hook: `work-post-tool-use.mjs`

**When:** `PostToolUse:^(Bash|apply_patch|Agent|spawn_agent|collaborationspawn_agent)$`
**Codex native path:** if enabled, `PostToolUse:^(Bash|apply_patch|Agent|spawn_agent|collaborationspawn_agent)$` in `.codex/hooks.json`.
**Declared side effects:** `read-only`, `local-write`.

Project-root manual: `.anamnesis/codex-instructions/file-AGENTS.md/codex-hook-work-post-tool-use.md`.
Inspect on request. Otherwise read only at its declared trigger if this handler lacks native support. Check per handler, not per event. Silent native success is possible. Never replay or preload.
<!-- /anamnesis:region -->
