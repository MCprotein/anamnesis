## anamnesis baseline

이 프로젝트는 [anamnesis](https://github.com/MCprotein/anamnesis) 로 관리됨.
세션마다 에이전트가 프로젝트 맥락을 처음부터 다시 배우지 않도록 컨텍스트·온톨로지·훅·스킬을 자동 동기화.

### 운영 원칙

- `<!-- anamnesis:region ... -->` 으로 감싸진 영역은 자동 갱신 대상. 직접 편집하지 말 것.
- 영역 밖은 자유. 사용자가 작성한 내용은 보존됨.
- 작업 시작 전 `.anamnesis/ontology/*.yaml` 와 `system_graph.yaml`(있을 경우) 의 온톨로지를 먼저 확인.
- 읽기·수정 작업 모두 필요한 원문 경로가 현재 요청·startup pointer·이번 세션의 근거로 이미 명확하면 그 원문을 직접 읽을 것. 경로만 주어졌다고 근거가 충분한 것은 아님. 필요한 근거가 누락·불명확·오래됨·불충분하면 `anamnesis context query "<검색어>"` 로 필요한 source pointer 를 찾고, 반환된 `source_path` / `stable_ref` 원문을 읽은 뒤 주장하거나 수정할 것. 수정 작업이라는 이유만으로 query 를 강제하지 않음. query snippet 과 compact digest 는 근거가 아니라 위치 힌트임.
- 필수 온톨로지·active handoff 확인은 유지함. 이미 완료된 native startup 탐색은 재실행하지 않음. 현재 작업에 필요한 원문은 직접 확인하되, 이번 세션에서 읽었고 변경되지 않은 원문은 중복해서 읽지 않음. compact 요약이나 포인터만 받은 경우 원문 확인을 대체하지 않음. 서로 독립적인 startup 확인과 이미 경로를 아는 원문 읽기는 가능한 경우 한 번의 도구 호출에 묶고, 확인된 제약을 적용한 뒤 답변하거나 수정할 것. 새로 발견한 pointer 는 확인 후 후속으로 읽으며, 파일 누락·읽기 실패를 숨기지 않음.
- 초기 호출은 필요한 원문 읽기와 필수 startup 확인을 바로 묶음. 경로가 주어졌거나 지침이 이미 로드됐으면 불필요한 사전 목록 탐색 없이 시작하고, 같은 AGENTS.md 를 다시 읽지 않음. 경로가 틀리거나 읽기에 실패하면 필요한 범위만 탐색함. 요청·현재 근거에서 근거 부족이 이미 명확하면 query 를 서로 독립적인 초기 확인과 같은 호출에 묶음. 검색 필요성을 확인하려고 오래된 원문을 먼저 읽는 별도 호출은 추가하지 않음. query 결과가 있어야 정할 수 있는 원문 읽기는 결과 확인 후 수행함.
- 자동 startup 확인이나 작업 중 보조 checkpoint/orientation 은 현재 사용자가 요청한 작업의 일부로만 수행하고, 확인이 끝나면 원래 작업을 계속할 것. 이 절차와 과거 handoff 는 현재 요청의 권한이나 범위를 넓히지 않음.
- `anamnesis checkpoint` 로 시작하는 hook 주입이 점검 보고를 요청하면, 그 보고는 사용자가 켠 점검의 결과이며 알림 응답이 아님. 알림에 한 줄로 답하라는 규칙은 이 보고에만 적용하지 않음. 점검 항목마다 확인한 내용과 조치를 쓰고, 다른 사용자 규칙은 그대로 따를 것.
- 사용자가 `/load-context` 또는 `/handoff-prepare` 자체만 명시적으로 요청한 경우에는 해당 결과를 제공한 뒤 멈춤.
- 라이브러리 갱신 반영: `anamnesis apply --dry-run` 으로 변경 검토 → 문제 없으면 `anamnesis apply`.
- `.claude/hooks`, `.claude/commands`, `.claude/skills`, `.codex/skills`, `.codex/hooks.json`, `.anamnesis/codex-native-hooks` 같은 실행 가능/에이전트 동작 어댑터는 `--allow-exec-adapters` 플래그가 있어야만 갱신됨 (supply-chain 보호).

### 자주 쓰는 커맨드

- `/load-context` — 현재 프로젝트의 온톨로지를 한눈에 요약.
- `/handoff-prepare` — 작업 인계서 작성. 토큰 한도 임박 시 또는 다른 도구로 전환 전에 호출.
  결과는 `.anamnesis/handoff/<ts>.md` 아카이브와 `.anamnesis/handoff/active.md` 현재 작업 인덱스에 저장되고, 다음 세션 시작 시 active open task 요약과 warm archive source pointer 로 compact 자동 주입됨.
- `anamnesis-init` skill — 에이전트가 `anamnesis init` 을 대신 진행할 때 README/docs 처리 방식을 객관식으로 물어보고 CLI 플래그를 선택.
- `doc-freshness-review` skill — `anamnesis context diagnose` 이후 CLI가 확정할 수 없는 README/CLAUDE/docs 의미적 stale claim 을 에이전트가 증거 기반으로 검토.
- `anamnesis context query "<terms>"` — startup context 를 늘리지 않고 필요한 문서/온톨로지/핸드오프 source pointer 를 찾기. 결과 원문을 읽은 뒤 사용.
- `anamnesis status` — 설치된 fragment·드리프트 상태.
- `anamnesis apply --dry-run` — 라이브러리 갱신 변경사항 미리보기.

### Session start: handoff 자동 확인 (도구 비종속)

세션 시작 시 (Claude Code · Codex · Cursor 어느 도구든) 다음 절차 따를 것:

1. `.anamnesis/handoff/` 디렉토리 존재 확인.
2. `.anamnesis/handoff/active.md` 가 있으면 먼저 읽고 현재 작업 인덱스로 사용.
3. `Current focus` / `Active tasks` 가 가리키는 archive 중 `closed`, `cold`, `deprecated`, `superseded` 가 아닌 warm archive 를 필요한 경우 추가로 읽기. `Recently completed` 포인터와 cold/deprecated archive 는 startup context 로 취급하지 않음.
4. frontmatter (created/updated / agent / git_ref) 와 본문 (Goal / Done / In flight / Decisions / Open questions / Next steps) 을 task context 로 받아들이고 작업 재개.
5. `git log` 의 완료 커밋이나 현재 파일 상태 같은 정확한 근거로 핸드오프 작업이 이미 완료됐음이 명확하면 stale handoff 를 별도 확인 없이 무시할 수 있음. 현재 요청과 같은 작업인지, 계속해야 하는지, 버려도 되는지 경계가 불명확하면 사용자에게 확인할 것.

Claude Code 는 SessionStart 훅 (`inject-handoff.sh`) 으로 compact handoff 요약과 source pointer 가 자동 stdout 주입됨. 전문 주입은 `ANAMNESIS_SESSION_CONTEXT_MODE=full` 디버그 모드에서만 사용.
Codex 는 `--allow-exec-adapters` 로 `.codex/hooks.json` native SessionStart wrapper 가 설치된 경우 compact ontology/handoff 요약과 source pointer 가 자동 주입되고, 설치되지 않은 환경에서는 위 절차를 **agent 가 매 세션 시작 시 직접 수행**해야 함.
Cursor 는 native SessionStart hook 이 없으므로 위 절차를 **agent 가 매 세션 시작 시 직접 수행**해야 함.
Claude Code/Codex 는 Stop 훅 (`handoff-reminder.sh`) 으로 커밋되지 않은 변경이 최신 handoff 보다 새로울 때 `/handoff-prepare` 실행을 알림. reminder 자체는 handoff 작성 요청이 아니므로 archive 나 `active.md` 를 자동 생성·수정하지 않음. 같은 git dirty fingerprint 에서는 중복 출력하지 않음.
