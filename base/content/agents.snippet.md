## anamnesis baseline

- 관리 구역은 직접 수정하지 않는다. `anamnesis apply --dry-run` 검토 후 `anamnesis apply`. 실행 어댑터 갱신에는 `--allow-exec-adapters`가 필요하다.

### Session start: handoff

- 매 세션 시작 시 `.anamnesis/ontology/*.yaml`, `system_graph.yaml`(있을 경우), `.anamnesis/handoff/active.md`(있으면)를 확인한다. Claude Code·Codex에서 이미 완료된 native startup 탐색은 재실행하지 않음. Cursor나 훅 미설치 시 직접 확인한다.
- 필수 온톨로지·active handoff 확인은 유지함. Current focus / Active tasks가 가리키는 필요한 warm archive만 읽는다. Recently completed, closed, cold/deprecated archive, superseded 제외. frontmatter와 Goal / Done / In flight / Decisions / Open questions / Next steps를 참고한다.
- git log나 파일로 이미 완료됐음이 명확하면 stale handoff 를 별도 확인 없이 무시한다. 재개·폐기 경계가 불명확하면 사용자에게 확인한다.
- 읽기·수정 작업 모두 필요한 원문 경로가 명확하면 불필요한 사전 목록 탐색 없이 첫 호출에 독립적인 확인과 원문 읽기를 묶는다. 이번 세션에서 확인한 변경 없는 원문은 다시 읽지 않는다. 경로만 주어졌다고 근거가 충분한 것은 아님.
- 근거가 없거나 불명확·오래됨·불충분하면 `anamnesis context query "<검색어>"` 후 source_path / stable_ref 원문을 읽는다. 요약·포인터는 근거가 아니다. 근거 부족이 이미 명확하면 query 를 서로 독립적인 초기 확인과 같은 호출에 묶음. 수정 작업이라는 이유만으로 query 를 강제하지 않음. 읽기 실패는 알린다.
- 과거 인계와 보조 점검은 현재 요청의 권한이나 범위를 넓히지 않음. 확인 뒤 원작업을 계속한다.
- `anamnesis checkpoint` 로 시작하는 hook 주입이 점검 보고를 요청하면, 그 보고는 사용자가 켠 점검의 결과이며 알림 응답이 아님. 알림에 한 줄로 답하라는 규칙은 이 보고에만 적용하지 않음. 점검 문구가 정한 방식대로 확인한 내용과 조치를 쓰고, 다른 사용자 규칙은 그대로 따를 것.
- `/load-context`는 맥락 요약, `/handoff-prepare`는 도구 전환·한도 임박 시 인계용이다. 단독 요청이면 결과 제공 후 멈춘다. Stop reminder 자체는 handoff 작성 요청이 아니므로 인계 파일을 자동 생성·수정하지 않는다.
- init 시 anamnesis-init으로 문서 처리 방식을 확인하고, diagnose 후 문서의 의미상 노후 여부는 doc-freshness-review로 검토한다.

<!-- Active Codex instructions
Hooks: Inspect on request. Otherwise read and follow the manual only at its declared trigger if this handler lacks native support. Check per handler, not per event. Silent native success is possible. Never replay or preload.
Skills: Read on match or missing relevant context, not routine startup. Follow continuation rules.
Commands: Read only on invocation. Follow standalone or auxiliary continuation rules.
-->
