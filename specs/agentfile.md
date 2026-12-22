# Agentfile 스펙 (v1 / v2)

> `Agentfile` / `agentfile.yaml` 은 프로젝트에서 anamnesis 가 **단일 진실의 소스(single source of truth)** 로 삼는 파일이다.
> 어떤 fragment 를 설치했고, 어떤 도구를 타겟하며, 어떤 파라미터를 썼는지 명시한다.
> **사람이 편집 가능** 해야 하고, **머신이 파싱 안정** 해야 하며, **diff 친화적** 이어야 한다.

---

## 1. 파일 발견 (discovery)

anamnesis CLI 는 다음 순서로 찾는다:

1. `$PWD/Agentfile`
2. `$PWD/agentfile.yaml`
3. `$PWD/agentfile.yml`
4. `$PWD/.anamnesis/agentfile.yaml`

하나만 존재해야 한다. 둘 이상 발견 시 **에러**. (혼란·드리프트 방지)

**권장**: `Agentfile` 이름 사용 (Dockerfile 관습). 확장자 없음. 내부 포맷은 YAML.

---

## 2. 최소 예시

```yaml
version: 2

project:
  name: example-service

tools:
  - claude-code

fragments:
  - id: k8s
    version: 2
```

---

## 3. 완전한 예시

```yaml
version: 2

project:
  name: example-service
  description: >
    Example workspace managed across multiple agent tools.
  scopes:
    - path: .
    - path: apps/api
      extends: .
      overrides:
        tools: [claude-code]

tools:
  - claude-code
  - codex

fragments:
  - id: k8s
    version: 2
    params:
      namespace_style: workload-per-namespace

  - id: prisma
    version: 3
    params:
      schema_path: prisma/schema.prisma

  - id: nextjs
    version: 2
    adapters:
      claude-code: true
      codex: false     # Next.js 어댑터는 CC 에서만 활성

declined:
  - id: fastapi
    reason: 이 repo 는 Python 워크로드 없음
    declined_at: 2026-04-23

settings:
  ontology_file: system_graph.yaml # legacy / optional user-managed ontology overlay
  agents_md_path: AGENTS.md
  claude_md_path: CLAUDE.md      # Claude Code entrypoint surface
  commit_on_apply: false       # future-reserved; 현재 CLI 는 자동 커밋하지 않음
  backup_retention: 10         # 최근 N개 백업만 유지
  max_warm_handoff_archives: 5 # active.md 없을 때 startup/resume 이 warm 으로 보는 최신 archive 수
  max_cold_handoff_age_days: 90 # cold archive 가 GC review 후보가 되는 age budget
  max_handoff_bytes: 524288    # handoff 전체 byte budget; 초과 시 diagnostics/GC 경고
  work_prompt_capture:          # 새 init 은 bounded; 명시적 off 가능
    preset: bounded
    ttl: PT24H
    max_entry_bytes: 262144
    max_total_bytes: 2097152
    max_entries: 64

overrides:
  regions:
    - file: AGENTS.md
      region_id: k8s
      locked: true             # 사용자 소유 힌트; 현재 hard update lock 은 아님
      reason: 팀 합의로 문구 직접 관리
```

---

## 4. 스키마 (필드별)

### 4.1 최상위

| 키 | 타입 | 필수 | 설명 |
|---|---|---|---|
| `version` | `int` | ✅ | Agentfile 스키마 버전. 현재 `2`; `1`은 strict historical schema로 읽고 명시적 migration을 제공 |
| `project` | `Project` | ✅ | 프로젝트 메타 |
| `tools` | `string[]` | ✅ | 활성 어댑터. `claude-code` \| `codex` \| `cursor`. `init` 기본값은 `claude-code`; 첫 설치부터 전체 surface 를 원하면 `anamnesis init --tools all` 을 사용한다. |
| `fragments` | `Fragment[]` | ✅ | 설치된 fragment 목록 (순서는 병합 우선순위) |
| `declined` | `Declined[]` | ⛔ | 의도적으로 거절한 fragment. rulebook 재제안 방지 |
| `settings` | `Settings` | ⛔ | 프로젝트 레벨 동작 조정 |
| `overrides` | `Overrides` | ⛔ | 리전/파일별 특수 취급 |

### 4.2 `project`

| 키 | 타입 | 필수 | 설명 |
|---|---|---|---|
| `name` | `string` | ✅ | 프로젝트 식별자 |
| `description` | `string` | ⛔ | 선택적 프로젝트 설명 메타데이터 |
| `scopes` | `Scope[]` | ⛔ | 모노레포 하위 스코프 (v0.2+). 비우면 루트 단일 스코프 |

### 4.3 `Scope` (모노레포 — v0.2+)

| 키 | 타입 | 필수 | 설명 |
|---|---|---|---|
| `path` | `string` | ✅ | 프로젝트 루트 기준 상대 경로 |
| `extends` | `string` | ⛔ | 다른 scope `path` 를 베이스로 상속 |
| `overrides` | `object` | ⛔ | 이 스코프만의 `tools` / `fragments_add` / `fragments_remove` 부분 오버라이드 |

단일 프로젝트는 `scopes` 를 생략하거나 `- path: .` 만 둔다. 모노레포는
루트와 하위 앱/패키지를 scope 로 선언한다.

### 4.4 `Fragment`

| 키 | 타입 | 필수 | 설명 |
|---|---|---|---|
| `id` | `string` | ✅ | 라이브러리의 fragment id (예: `prisma`) |
| `version` | `int` | ✅ | 설치된 fragment 버전. `apply` 가 참조 |
| `params` | `object` | ⛔ | fragment 파라미터 값. 현재 렌더링에 쓰지 않는다(아래 참고) |
| `adapters` | partial `object<tool, bool>` | ⛔ | 어댑터별 활성/비활성 오버라이드. 필요한 도구만 적는다. 기본: `tools` 전부 활성 |
| `pinned` | `bool` | ⛔ | `true` 면 `apply` 가 자동 bump 하지 않고 `fragments/<id>/.versions/<version>/`(base 는 `base/.versions/<version>/`) 에서 해당 버전을 렌더링. `apply --bump-pinned` 로만 명시적 bump |

`adapters` 는 fragment entry 단위의 렌더링 게이트다. 값이 없거나
`true` 인 어댑터는 활성이고, `false` 인 어댑터는 해당 fragment 의 모든
capability 렌더링을 건너뛴다. capability 자체의 `adapters_supported` 제한이
더 좁으면 그 제한이 우선한다. 즉 `adapters: { cursor: true }` 라고 적어도
fragment capability 가 Cursor 렌더러를 지원하지 않으면 출력되지 않는다.

이미 이전에 생성된 managed file/region 을 삭제하는 의미는 아니다. 어댑터를
끄면 이후 `apply`/`doctor` 렌더 계획에서 제외되고, 기존 산출물 정리는 별도
repair/migration 단계에서 다룬다.

`params` 는 아직 렌더링에 쓰지 않는다. parser 는 `params` 값이 객체인지만
검사한다. `init`, `apply`, `status`, `doctor` 의 렌더 계획은 렌더러에 빈
`params` 를 넘긴다. fragment manifest(`fragment.yaml`)에는
params 를 선언하는 필드가 없다. 그래서 위 예시의 `params` 값은 현재
출력에 영향을 주지 않는다.

**순서** — 선언 순서를 기본으로 하되 `requires` 의존 fragment 를 먼저 렌더링하도록 위상 정렬한다. 선언된 `conflicts`, 누락된 의존성, 최소 버전 미달, 의존성 cycle 은 오류이며 단순한 뒤 항목 우선 덮어쓰기로 해결하지 않는다.

### 4.5 `Declined`

| 키 | 타입 | 필수 | 설명 |
|---|---|---|---|
| `id` | `string` | ✅ | 거절한 fragment id |
| `reason` | `string` | ⛔ | 로그용 이유 |
| `declined_at` | `string` | ⛔ | 선택적 거절 시각. ISO 8601 권장, parser 는 과거 값 보존을 위해 문자열로 유지 |

rulebook 이 `declined` 에 있는 fragment 를 매칭해도 **다시 제안하지 않는다**. 다시 제안받으려면 해당 `declined` 항목을 명시적으로 제거한다. 현재 CLI에는 `--force-rescan` 옵션이 없다.

### 4.6 `Settings`

| 키 | 타입 | 기본값 | 설명 |
|---|---|---|---|
| `ontology_file` | `string` | `system_graph.yaml` (개인 경로 모드 `init`: `.anamnesis/system_graph.yaml`) | 사용자 관리 top-level 온톨로지 파일 위치. 효과가 있는 값은 `system_graph.yaml`과 `.anamnesis/system_graph.yaml` 두 개다. 다른 값은 `system_graph.yaml`로 보고 `doctor`가 경고한다. fragment ontology slices 는 별도로 `.anamnesis/ontology/<id>.yaml` 에 렌더링됨 |
| `agents_md_path` | `string` | `AGENTS.md` | canonical content 파일 경로 |
| `claude_md_path` | `string` | `CLAUDE.md` | Claude Code entrypoint 파일 경로. canonical project memory 는 AGENTS.md 이며 CLAUDE.md 는 그 위치를 가리키는 CC 특화 managed region 을 담음 |
| `commit_on_apply` | `bool` | `false` | **v1 reserved no-op.** 현재 CLI 는 이 값을 읽어도 자동 커밋하지 않는다. 향후 자동 커밋은 이 필드를 조용히 활성화하지 말고 별도 UX 또는 schema migration 으로 다룬다. |
| `backup_retention` | `int` | `10` | 백업 디렉토리 유지 개수. 0 = 무제한 |
| `max_warm_handoff_archives` | `int` | `5` | active reference 가 없을 때 warm 으로 취급할 최신 handoff archive 개수. 0 = 자동 최신 archive fallback 없음 |
| `max_cold_handoff_age_days` | `int` | `90` | cold handoff archive 가 review 후보가 되는 age budget |
| `max_handoff_bytes` | `int` | `524288` | `.anamnesis/handoff` 전체 byte budget. 초과 시 `status`/`doctor`/`context diagnose`/`gc` 가 경고 또는 후보를 보고 |
| `work_policy` | `WorkPolicyConfig` | 새 init: `adaptive` reconciliation + `advisory` review + `auto` delegation(사용자 정책이 있으면 쓰지 않음); 생략 시 사용자 `settings.yaml` 값, 그것도 없으면 전체 `off` | v2 전용 Work reconciliation/review/delegation 정책. 각 기능은 명시적 `off`로 비활성화할 수 있다. 해결된 정책은 Work contract revision에 snapshot으로 고정하며 live Agentfile 변경은 drift로 보고 |
| `checkpoint` | `CheckpointConfig` | 생략 시 사용자 `settings.yaml` 값, 그것도 없으면 `{ enabled: false }` | v2 전용 주기 점검 설정. 아래 "사용자 설정과 우선순위" 참고 |
| `work_prompt_capture` | `WorkPromptCaptureConfig` | 새 init: `{ preset: bounded }`; 생략 시 `{ preset: off }` | v2 전용 UserPrompt 임시 보존 정책. `bounded`이면 exact decoded text를 private stage에 저장하며, 명시적 allocation/provisional/discard 전에는 Work source로 만들지 않음. 설치 Git diff에서 검토하고 원하지 않으면 `off`로 설정 |

#### 사용자 설정과 우선순위

`work_policy`와 `checkpoint`는 `~/.anamnesis/settings.yaml`에도 쓸 수 있다.
값은 제품 기본값, 사용자 설정, 프로젝트 Agentfile 순서로 합치며 뒤의 값이
이긴다. `work_prompt_capture`는 Agentfile에만 쓴다.

- `work_policy`는 `reconciliation`, `review`, `delegation` 구역을 통째로 바꾼다. 구역 안에서 생략한 값은 사용자 설정에서 이어받지 않는다. 사용자 정책의 `required` 리뷰는 프로젝트가 낮출 수 없다.
- `checkpoint`는 필드마다 합친다. 사용자 설정의 `enabled: false`는 항상 이긴다. `stop_continue`는 사용자 설정이 `true`일 때만 켜진다.

```bash
anamnesis context policy configure --scope user --preset recommended --dry-run
anamnesis context policy configure --scope user --preset recommended
```

사용자 정책이 있으면 `init`은 Agentfile에 `work_policy`를 쓰지 않는다.
프로젝트에도 남기려면 `init --project-policy`를 쓴다.

`checkpoint` 필드는 다음과 같다.

| 키 | 타입 | 기본값 | 설명 |
|---|---|---|---|
| `enabled` | `bool` | `checkpoint` 구역이 없으면 `false`, 구역이 있으면 `true` | 주기 점검 사용 여부 |
| `interval` | `string` | `PT20M` | 점검 간격. 최소 `PT1M` |
| `prompt` | `string` | 내장 점검 문구 | 점검 때 넣는 문구. 최대 4,000자 |
| `stop_continue` | `bool` | `false` | 점검 시각이 지난 뒤 멈추려 할 때 한 번 붙잡을지 여부 |
| `wake_timer` | `bool` | `true` | 백그라운드 깨우기 타이머 안내 여부 |
| `max_unproductive` | `int` | `3` | 진척 없는 점검의 허용 횟수. 최대 100 |
| `max_idle_wakes` | `int` | `6` | 진척 없는 깨우기의 허용 횟수. 최대 1000 |

CLI 1.26 이하는 `settings.checkpoint`가 있는 Agentfile을 거부한다. 팀원의 CLI
버전이 섞여 있으면 `checkpoint`는 사용자 `settings.yaml`에 둔다. 해석된 값은
`anamnesis checkpoint show`로 확인한다. 동작과 도구별 지원 범위는
[HOOKS.md](../docs/HOOKS.md)와 [ADAPTER-PARITY.md](../docs/ADAPTER-PARITY.md)를 따른다.

#### 문서 경로

`agents_md_path`와 `claude_md_path`는 `init`, `apply`, `status`, `doctor`가
모두 따른다. 처음 설치할 때는 `anamnesis init --agents-md-path <path>
--claude-md-path <path>`로 정한다. 공유 저장소에서는 예를 들어
`.anamnesis/AGENTS.md`와 `CLAUDE.local.md`를 쓰면 공용 `AGENTS.md`와
`CLAUDE.md`를 바꾸지 않는다. 두 값의 규칙은 다음과 같다.

- 프로젝트 루트 기준 상대 경로이고 `/`로 구분한다. `..`, 절대 경로, `./`로 시작하는 경로는 쓸 수 없다.
- `.md`로 끝나야 한다.
- `.git/`, `.claude/`, `.codex/`, `.cursor/` 아래는 쓸 수 없다. `.anamnesis/`는 바로 아래 파일만 쓸 수 있고 하위 폴더는 쓸 수 없다.
- 두 값이 대소문자만 다르면 거부한다.
- `tools`(scope override 포함)에 `codex`가 있으면 `agents_md_path`는 `AGENTS.md`여야 한다. Codex는 저장소 루트에서 작업 폴더까지의 `AGENTS.md`만 읽기 때문이다.

규칙을 어기면 `init`과 `apply`는 오류로 멈춘다. `doctor`는 `settings-invalid` 오류로 보인다. 그 밖의 명령은 `AGENTS.md`와 `CLAUDE.md`를 쓴다.

경로를 바꾼 뒤 `apply`를 실행하면 새 경로에 구역을 만든다. 옛 파일의 구역은
지우지 않고, 어떤 블록을 손으로 지울지 출력한다. `doctor`도 같은 내용을
`managed-region-relocated` 경고로 보인다. 블록을 지운 뒤 다시 `apply`하면
manifest에서 옛 항목을 뺀다. 이 안내는 같은 scope 안에서, 옛 파일이 scope
바로 아래 또는 `.anamnesis/` 바로 아래에 있을 때만 나온다. 그 밖의 옛 항목은
manifest에 그대로 남고 파일도 바뀌지 않는다.

#### 개인 경로 모드

`agents_md_path`나 `claude_md_path` 중 하나라도 기본값이 아니면 개인 경로
모드다. 이 모드에서 다음 규칙을 따른다.

- `init`은 `ontology_file`을 `.anamnesis/system_graph.yaml`로 쓴다. 그래서 첫 `system_graph.yaml` 초안도 그 위치에 생긴다. 이유: 공용 루트에 새 파일을 만들지 않는다.
- CLI는 `ontology_file`이 가리키는 위치를 먼저 읽고, 없으면 다른 위치를 읽는다. SessionStart hook도 같은 순서로 읽는다.
- `apply`는 루트의 `system_graph.yaml`을 옮기지 않는다. 사용자 관리 파일이고 manifest가 추적하지 않기 때문이다. `doctor`가 `system-graph-location` 경고로 옮길 경로를 보인다. 두 위치에 모두 파일이 있을 때와 개인 경로 모드인데 `ontology_file`이 루트일 때도 같은 경고를 낸다.
- hook·명령·skill은 계속 `--allow-exec-adapters`가 있을 때만 쓴다. 플래그가 있어도 git이 추적하는 경로, git이 무시하지 않는 경로, git 저장소 밖의 경로는 `blocked`로 두고 manifest에 기록하지 않는다. `.gitignore`는 고치지 않는다. `.git/info/exclude`에 `.claude/`를 넣는다.
- hook 등록은 `.claude/settings.json` 대신 `.claude/settings.local.json`에 쓴다. 이 파일도 git이 무시해야 쓴다. 공용 `.claude/settings.json`에 같은 command가 이미 있으면 로컬에 더하지 않고 경고한다.
- anamnesis가 `.claude/settings.local.json`에 더한 항목은 `.anamnesis/claude-settings-local.json`에 (event, matcher, command)로 기록한다. 더할 때는 기록을 먼저 쓰고, 지울 때는 설정을 먼저 쓴다. 다음 `apply`에서 더는 필요 없는 항목은 세 값이 정확히 같은 항목만 지운다. 기록이 없거나 읽을 수 없으면 지우지 않는다. 다른 키와 사용자 항목은 그대로 둔다.
- 기본 모드로 돌아와 `--allow-exec-adapters`로 `apply`하면 기록한 항목을 `.claude/settings.local.json`에서 지우고 기록 파일을 지운다.

`work_prompt_capture.preset: bounded`는 `ttl`(지원되는 양의 `PT...`
duration), `max_entry_bytes`, `max_total_bytes`, `max_entries`를 선택적으로
받는다. 기본값은 각각 `PT24H`, `262144`, `2097152`, `64`다. hard cap은
30일, 8 MiB/entry, 64 MiB total, 1024 entries이며 total은 entry보다 작을
수 없다. 원문은 Git·backup·context index에서 제외되는 `0700`/`0600`
private staging 경로에만 남고, hook context·stdout/stderr·diagnostics에는
stage ID와 제어 문구만 노출한다. Agentfile 정책이 capture 여부와 범위를
결정한다. 사용자는 설치 Git diff에서 이 설정을 검토하고 필요하면
`preset: off`로 비활성화한다. TTL은 다음 capture 또는 명시적
`anamnesis work prompt gc` 실행에서 집행되며 daemon을 만들지 않는다.

### 4.7 `Overrides`

| 키 | 타입 | 설명 |
|---|---|---|
| `regions` | `RegionOverride[]` | 리전 단위 특수 처리 |
| `files` | `FileOverride[]` | 파일 단위 특수 처리 |

`RegionOverride`:

| 키 | 타입 | 필수 | 설명 |
|---|---|---|---|
| `file` | `string` | ✅ | 대상 파일 |
| `region_id` | `string` | ✅ | 리전 id |
| `locked` | `bool` | ⛔ | 사용자 소유권 힌트. 현재 `apply` hard-lock 은 아님; 실제 보호는 manifest drift detection 이 담당 |
| `reason` | `string` | ⛔ | 로그용 |

`FileOverride` — 파일 전체를 사용자 소유로 선언:

| 키 | 타입 | 필수 | 설명 |
|---|---|---|---|
| `path` | `string` | ✅ | 파일 경로 |
| `locked` | `bool` | ⛔ | 사용자 소유권 힌트. 현재 `apply` hard-lock 은 아님; 실제 보호는 manifest drift detection 이 담당 |

---

## 5. 검증 규칙 (validation)

검증은 두 층으로 나뉜다. `parseAgentfile` 은 파일 하나만 보고 판단할
수 있는 schema / semantic 오류를 거부한다. fragment library, rulebook,
manifest, filesystem 상태가 필요한 검증은 `status`, `doctor`, `init`,
`apply` 같은 command 레이어가 담당한다.

### 5.1 Parser-level hard errors

`Agentfile` 을 읽는 즉시 거부:

1. `version` 이 지원 범위 밖 (`1`과 `2`만 지원)
2. `project.name` 누락 또는 빈 문자열
3. `tools` 누락, 빈 배열, 또는 알 수 없는 어댑터 이름
4. `fragments[].id` 누락 또는 중복
5. `fragments[].version` 이 양의 정수가 아님
6. `fragments[].adapters` 에 알 수 없는 어댑터 키가 있음
7. `declined[].id` 누락 또는 중복
8. `project.scopes[].path` 중복
9. `project.scopes[].extends` 가 선언되지 않은 scope path 를 가리킴
10. `project.scopes[].extends` 가 자기 자신을 가리킴
11. YAML 문법 오류 또는 필드 타입 오류
12. 해당 version 스키마가 모르는 필드. `params` 는 fragment 별 자유
    입력으로 열려 있지만, 그 외 top-level / nested object 는 strict 하게
    검증한다. `work_policy`, `checkpoint`, `work_prompt_capture`는 v2에서만
    허용한다.

### 5.2 Library/project-aware diagnostics

다음 검증은 파일 단독으로는 판단할 수 없으므로 command 레이어에서
에러 또는 경고로 보고한다:

- 존재하지 않는 `fragments[].id`
- pinned fragment archive 누락 또는 archive 내부 version 불일치
- 설치된 fragment 의 버전이 라이브러리의 최신보다 낮음
- `scopes[].extends` cycle
- `declined` 에 있는데 현재 rulebook 과 매칭되지 않는 stale declined
  entry

다음 두 가지는 현재 진단하지 않는다. 없는 `scopes[].path` 는 `apply` 가
새로 만든다. manifest 에 없는 `overrides.regions[].region_id` 는 보고하지
않는다.

`status` 는 가능한 한 drift / update / stale 상태를 구조적으로
보고하고, `doctor` 는 사용자가 실행할 수 있는 repair guidance 를 붙인다.

`params` 진단은 구현하지 않았다. fragment manifest 에 params 선언이
없으므로, 라이브러리가 선언하지 않은 `params` 키와 필수 파라미터
누락을 command 레이어가 판단할 수 없다. params 선언 schema 를 추가할
때 이 두 진단을 함께 추가한다.

---

## 6. 진화 (schema evolution)

### 6.1 버전 올리는 시점

다음 중 하나:
- 필드 이름 변경
- 필드 의미 변경
- 필수 필드 추가

v1.0 freeze 이후에는 strict parser 정책 때문에 선택 필드 추가도 schema
version bump 또는 명시적 parser-policy 변경과 compatibility test 가 필요하다.
`fragments[].source` 같은 registry metadata 는 v1 에 추가하지 않는다.

### 6.2 마이그레이션

`anamnesis apply` 는 schema migration 이 필요하면 렌더링을 중단하고 먼저 migration 을 실행하도록 안내한다. 자동 변환하지 않는다.

```bash
anamnesis migrate agentfile          # v1 → v2 diff 미리보기
anamnesis migrate agentfile --apply  # 백업 후 실제 변환
```

현재 변환은 `version` 을 2로 바꾸며 기존 설정 값을 유지한다. Work 정책을 자동으로 켜지 않는다. YAML 재직렬화로 주석과 서식은 바뀔 수 있으므로 diff 를 확인한다.
상세 command contract 는 `docs/AGENTFILE-MIGRATIONS.md` 를 따른다.

### 6.3 하위 호환

v1 schema 는 CLI v1.0 에서 고정했다. 현재 CLI 는 v1 과 v2 를 모두 읽고, v1 은
명시적 migration 으로만 v2 로 바꾼다.

---

## 7. 생성 시점

`Agentfile` 은 다음 시점에 자동 생성/갱신:

| 시점 | 동작 |
|---|---|
| `anamnesis init` | 신규 생성. 자동 탐지한 fragments 와 의존성 반영. `declined` 는 사용자가 별도 편집 가능. |
| `anamnesis apply` | 버전 bump 반영. `declined` 는 유지. 이전 명령 `update --apply` 는 호환용으로만 남아 있다. |
| `anamnesis promote` | 라이브러리에 fragment 를 생성/보완하며 소비자 Agentfile 은 자동 수정하지 않음. 설치하려면 `fragments[]` 에 명시적으로 추가. |
| 사용자 직접 편집 | 허용. 다음 `apply` 시 검증. |

---

## 8. AGENTS.md / CLAUDE.md 와의 관계

- `Agentfile` 은 **설정/manifest**. 사람이 편집하는 소스.
- `AGENTS.md` 는 **canonical 컨텐츠**. anamnesis 가 fragment 의
  `content/agents.snippet.md` 들을 합쳐 생성하며 Claude Code, Codex,
  Cursor 가 공유해야 하는 프로젝트 메모리의 기준이다.
- `CLAUDE.md` 는 **Claude Code 특화 entrypoint**. `claude-code` 도구가
  활성화된 scope 에서 anamnesis 는 관리 region 을 추가해 canonical
  `AGENTS.md`, ontology, handoff 위치로 Claude Code 를 안내한다. 기존
  수동 prose 는 region 밖에 보존된다. Claude Code 의 native
  hook/skill/command 출력은 주로 `.claude/` 아래에 렌더링된다.

셋은 서로 다른 층이다:
- Agentfile → "무엇을 설치했는가"
- AGENTS.md → "모든 에이전트가 알아야 할 것"
- CLAUDE.md / `.claude/` → "Claude Code 가 이 프로젝트에서 쓰는 native surface"

---

## 9. 예: 스택 진화 시나리오

**초기 (init)**:
```yaml
version: 2
project: { name: backend-api }
tools: [claude-code]
fragments:
  - { id: nestjs, version: 1 }
```

**prisma 도입 후 (status/apply → suggest → Agentfile 확장)**:
```yaml
version: 2
project: { name: backend-api }
tools: [claude-code]
fragments:
  - { id: nestjs, version: 1 }
  - { id: prisma, version: 3, params: { schema_path: prisma/schema.prisma } }
```

**Codex 팀 합류 (tools 확장)**:
```yaml
version: 2
project: { name: backend-api }
tools: [claude-code, codex]
fragments:
  - { id: nestjs, version: 1 }
  - { id: prisma, version: 3, params: { schema_path: prisma/schema.prisma } }
declined:
  - { id: nextjs, reason: backend-only, declined_at: 2026-05-01 }
```

**특정 리전 팀 수동 관리 전환**:
```yaml
# ...위와 동일...
overrides:
  regions:
    - file: AGENTS.md
      region_id: prisma
      locked: true # ownership hint; not a hard update lock in current CLI
      reason: 팀 협의 후 prisma 가이드 수동 관리
```

---

## 10. v1 freeze decisions

- `settings.commit_on_apply` 은 v1 reserved no-op 으로 유지한다. 제거하지
  않으므로 v1.0 에 built-in migration 은 필요 없다.
- `overrides.regions[].locked` / `overrides.files[].locked` 는 ownership hint
  이며 hard update lock 이 아니다.
- `declined_at` 은 string 으로 유지한다. ISO 8601 은 권장이지만 parser 는
  날짜 형식을 강제하지 않는다.
- `fragments[].source` 와 generic `sync` 설정은 v1 에 없다. registry
  source metadata 와 remote sync 는 post-v1 schema/migration 판단 대상이다.
- v1 parser 는 unknown field 를 reject 한다. silent strip 은 금지한다.

상세 freeze record 는 `docs/AGENTFILE-V1-FREEZE.md` 를 따른다.

---

## 11. 구현 참조

- Agentfile parser: `cli/src/core/agentfile.ts`
- 의존성 정렬과 검증: `cli/src/core/fragments.ts`
- scope 상속과 추가/제거: `cli/src/core/scope.ts`, [MONOREPO.md](../docs/MONOREPO.md)
- fragment params: parser schema 는 `cli/src/core/agentfile.ts`, 렌더러에 넘기는 곳은 `cli/src/commands/init.ts`, `cli/src/commands/update.ts`, `cli/src/commands/render_plan.ts`. 선언 schema 와 진단은 없다(§4.4, §5.2).
- schema migration: `cli/src/commands/migrate.ts`
