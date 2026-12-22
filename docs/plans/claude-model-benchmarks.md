# Claude 모델 벤치마크 계획

> 이 문서는 Claude 5.5 측정 때의 계획 기록입니다. 최신 Claude 5.6 결과는 [claude-5-6](../benchmark-evidence/claude-5-6/README.md)에 있습니다.

상태: 2단계 전체 측정을 2026-12-08에 마쳤다. Work A/B와 Retrieval batching을 세 모델로 측정했다. 결과는 `docs/benchmark-evidence/claude-models/README.md`에 있다. 사용자 결정으로 Parallel A/B는 측정하지 않았다.

## 목표

계획 당시 README의 모델 벤치마크는 모두 Codex(GPT-6 Astra, GPT-5.6 Luna·Terra·Sol)로 측정했다.
같은 벤치마크를 Claude Code로 다시 측정한다.
대상 모델은 `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`다.

| 벤치마크 | Codex 실행 위치 | Claude 실행 방법 | 단계 |
| --- | --- | --- | --- |
| Retrieval batching | `docs/benchmark-evidence/retrieval-batching-candidate/run-*.py` | `scripts/benchmarks/retrieval_batching_agent.py` + `anamnesis benchmark agent-exec` | 1단계 실행기, 파일럿 완료 |
| Work continuity A/B | `cli/src/commands/benchmark_work_agent.ts` | `anamnesis benchmark work-agent-ab --agent=claude --model=<id>` | 1단계 실행기 |
| Parallel-agent A/B | `cli/src/commands/benchmark_work_parallel_agent_*.ts` | `anamnesis benchmark work-parallel-agent-ab --agent=claude --model=<id>` | 1단계 실행기 |
| Instruction-efficiency | `scripts/benchmarks/instruction_efficiency.py` | 없음 | 2단계 이후 |

Instruction-efficiency는 Codex app-server 프로토콜의 thread·turn 이벤트와 압축(compaction) 위치 제어에 묶여 있다.
`claude -p`에는 압축 위치를 정하는 수단이 없다.
그래서 이 연구는 1단계에서 다루지 않는다. README에는 "Claude에서는 측정하지 않음"으로 적는다.

## 실행 방법

### 공통 실행기

1. `cli/src/commands/benchmark_claude_exec.ts`가 `claude -p`를 실행한다.
2. `cli/src/commands/benchmark_claude_stream.ts`가 `stream-json` 출력을 Codex JSONL 이벤트로 바꾼다.
3. 기존 채점 코드(`parseCodexJsonl`, `parseStageJsonl`, Python 채점)는 바꾸지 않는다.

변환 규칙:

- `system/init` → `thread.started`. init의 모델, 도구, MCP 수, 플러그인, 권한 모드, CLI 버전을 요약에 남긴다.
- `StructuredOutput`을 뺀 모든 `tool_use`와 그 `tool_result` → `item.completed` `command_execution`.
  - Bash는 `input.command`를 그대로 쓴다. Python 채점의 `anamnesis context query` 판정이 이 글자를 본다.
  - 다른 도구는 `claude-tool:<이름> <입력 JSON>`으로 쓴다. Read 결과에 원문 marker가 있으면 원문 관찰로 센다.
  - child·reviewer 단계는 모든 도구 호출을 금지 이벤트로 센다. Codex와 같은 규칙이다.
- 마지막 `result`의 `structured_output` → `agent_message`, 그다음 `turn.completed`.
- `is_error`이거나 결과가 없으면 `turn.failed`. 재시도하지 않는다. 재시도는 쌍 비교를 깨뜨린다.

### 토큰 정규화

Claude의 `input_tokens`는 캐시를 뺀 값이다. Codex의 `input_tokens`는 캐시 읽기를 포함한다.

| 필드 | 계산 |
| --- | --- |
| `input_tokens` | uncached input + cache write + cache read |
| `cached_input_tokens` | cache read |
| `total_tokens` | `input_tokens` + `output_tokens` |
| `uncached_input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `cost_usd`, `model_usage` | Claude 원본 값. 따로 남긴다. |

`modelUsage`(모델별 합)가 있으면 그 합을 쓴다. 보조 모델 호출이 있어도 빠지지 않는다.
`cost_usd`는 Claude Code가 계산한 정가 추정이다. 구독 계정의 실제 청구액이 아니다.

### 격리

주의: 임시 `CLAUDE_CONFIG_DIR`는 키체인 OAuth를 읽지 못한다("Not logged in").

- 부모 환경에 `CLAUDE_CODE_OAUTH_TOKEN`이 있으면, 실행기는 호출마다 새 임시 `CLAUDE_CONFIG_DIR`을 만들고 호출 뒤 지운다. 이때 `ANTHROPIC_API_KEY`는 넘기지 않는다. 인증 경로는 하나만 쓴다.
- 토큰이 없으면 기존 config dir을 쓴다. 이 경우 동시 실행이 같은 `.claude.json`을 쓴다. 그래서 Parallel A/B `shadow`·`final`은 토큰이 없으면 시작하지 않는다.
- 사용자는 전체 측정 전에 `claude setup-token`으로 토큰을 만든다. 토큰 값은 저장소와 결과에 남기지 않는다.
  - 주의: Bash 도구의 하위 프로세스도 토큰을 물려받는다. 모델이 `env`를 실행하면 토큰이 출력에 나올 수 있다.
  - 그래서 실행기는 raw stream, 변환 출력, stderr를 쓰기 전에 `CLAUDE_CODE_OAUTH_TOKEN`·`ANTHROPIC_API_KEY` 값을 `[redacted]`로 바꾼다.
  - 한계: 값 전체가 같을 때만 가린다. 토큰의 일부, 다른 인코딩(base64 등), 8자보다 짧은 값은 가리지 못한다. 결과를 공개하기 전에 `sk-ant-` 문자열을 검색한다.
- 아래 방법으로 사용자 설정을 막는다.

- `--setting-sources project`: 사용자 settings, 사용자 CLAUDE.md, 사용자 hook, 사용자 플러그인을 읽지 않는다. 확인: 사용자 CLAUDE.md의 규칙이 모델에 보이지 않았다. 내장 플러그인만 남았다.
- `--strict-mcp-config`: MCP 서버 0개.
- `--disable-slash-commands`, `--no-session-persistence`.
- `--tools`와 `--allowedTools`에 같은 고정 목록, `--permission-mode dontAsk`.
  - Work A/B·Parallel A/B: `Bash,Read,Glob,Grep`(Codex `read-only`에 맞춤).
    - 차이: Claude에는 OS sandbox가 없다. 그래서 Bash로 파일을 쓸 수 있다. Codex `read-only` sandbox와 같지 않다. 하네스 설정표에 적는다.
  - Retrieval batching: `Bash,Read,Glob,Grep,Edit,Write`(Codex `workspace-write`에 맞춤).
  - Task(subagent) 도구는 주지 않는다. 모델이 스스로 subagent를 띄우면 외부 조율 설계가 깨진다.
- 환경 변수 허용 목록: `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TMPDIR`, `SHELL`, `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `ANAMNESIS_HOME`, `ANAMNESIS_STATE_HOME`. 부모 세션 변수(`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID` 등)는 넘기지 않는다.
- `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_AUTOUPDATER=1`.
- managed(정책) settings는 `--setting-sources`와 관계없이 읽힌다. 하네스 설정표에 적는다.
- fixture는 `os.tmpdir()`에 둔다. Claude Code는 세션 scratchpad 경로 아래 CLAUDE.md를 읽지 않는다.
- Retrieval harness는 `ANAMNESIS_HOME`·`ANAMNESIS_STATE_HOME`을 임시 폴더로 바꾼다. 사용자 `~/.anamnesis`를 바꾸지 않는다.
- 남은 위험: 기존 config dir의 `.claude.json`은 Claude Code가 갱신할 수 있다. 파일럿에서 fixture 경로는 기록되지 않았다.

### 지침 파일

Codex는 fixture의 `AGENTS.md`를 읽는다. Claude Code는 `CLAUDE.md`가 있으면 `AGENTS.md`를 따로 읽지 않았다.
Retrieval fixture에는 `CLAUDE.md`에 `@AGENTS.md` 한 줄을 둔다(`--claude-import`). anamnesis가 실제 Claude 프로젝트에 만드는 형태와 같다.
두 조건에 같은 파일을 두므로 쌍 비율에는 영향이 같다. 정책 글의 Codex 전용 문단은 그대로 둔다.

### effort

Codex가 `high`를 쓴 벤치마크(Retrieval batching, Parallel A/B)는 `--effort high`를 준다.
Work A/B Codex는 effort를 정하지 않았다. Claude도 정하지 않는다.
Codex `high`와 Claude `high`는 같은 뜻이 아니다. 결과에 적용 값을 적는다.

### 결과 위치

- Parallel A/B Claude 결과는 `docs/benchmark-evidence/work-parallel-agent-ab/v10-claude/`, 유료 시도 기록은 `v10-claude-attempts.jsonl`에 쓴다. Codex `v10` 결과와 시도 수를 섞지 않는다.
- Claude harness hash에는 `agent`를 넣는다. Codex harness hash는 바뀌지 않는다.
- Work A/B Claude `--write`는 `--output`이 필요하다. Codex 공개 결과를 덮어쓰지 않는다.
- Codex 표와 Claude 표를 한 표에 섞지 않는다.

## 시니어 검토

1차 토론에는 평가 방법론 시니어와 TS/CLI 시니어가 참여했다. 사용자 지시로 평가 방법론 시니어를 AI(LLM) 시니어로 바꾸었다. AI 시니어는 설계와 파일럿을 다시 검토했다. 평가 방법론 시니어의 의견은 AI 시니어가 동의한 부분만 남겼다.

## 비교 범위(AI 시니어 합의)

1. 주 지표는 total이다. 같은 모델 안에서 조건 A/B의 쌍별 log 비율로 본다.
   - 이유: total은 토큰이 cache write로 잡히든 cache read로 잡히든 한 번만 센다. 그래서 캐시 상태의 잡음이 작다.
   - Codex total도 cached input을 포함한다. 그래서 효과의 방향은 Codex와 비교할 수 있다.
2. cost는 핵심 보조 지표다. cost는 cache write 단가와 read 단가를 반영한다. 그래서 캐시 상태에 따라 흔들린다. 강한 주장에는 total과 cost의 방향이 같아야 한다.
   - 단가는 아래 표와 같다(1M 토큰당 달러). 파일럿 run 27개의 `model_usage`를 `cost_usd`에 최소제곱으로 맞추었다. 그 결과가 공개 단가와 정확히 같았다.

     | 모델 | uncached input | cache write(1시간, 2배) | cache read | output |
     | --- | ---: | ---: | ---: | ---: |
     | `claude-haiku-5-5` | 0.10 | 0.20 | 0.01(0.1배) | 0.50 |
     | `claude-sonnet-5-5` | 2.00 | 4.00 | 0.10(0.05배) | 10.00 |
     | `claude-opus-5-5` | 4.00 | 8.00 | 0.20(0.05배) | 20.00 |

   - haiku는 sonnet보다 단가가 20배 낮다. 그래서 haiku의 실행당 total이 더 커도 비용은 약 14배 낮다.
   - cache read 배수는 모델마다 다르다(haiku 0.1배, sonnet·opus 0.05배). 그래서 같은 쌍 비율이라도 cost 비율은 모델마다 다르게 나온다.
   - 주의: haiku는 prompt가 100K 토큰을 넘으면 단가가 $0.50/$2.50으로 오른다. 파일럿 호출은 모두 100K 아래였다. 전체 측정에서 큰 시나리오가 이 경계를 넘는지 기록한다.
3. fresh input(uncached + cache write)은 진단에만 쓴다. 캐시 TTL과 순서의 영향이 크다.
4. 쌍별 절대 차이(Δtotal)와 `num_turns`를 같은 모델 안에서 함께 보고한다.
   - 이유: tool round마다 전체 context를 다시 읽는다. StructuredOutput 호출도 round를 하나 더 쓴다.
   - 이 고정 비용이 쌍 비율을 1 쪽으로 당긴다.
5. Codex와는 시나리오별 효과의 방향(부호)과 대략의 크기만 비교한다. 절대 토큰 수와 비율의 정확한 크기는 비교하지 않는다. Claude 모델끼리의 절대 토큰과 output도 비교하지 않는다. thinking은 output에 들어가고, 모델마다 다르다.
6. 이 결과는 "Claude Code 하네스 안에서 anamnesis가 낸 효과"다. GPT와 Claude 모델의 비교가 아니다. 하네스 설정표를 공개한다. 설정표에는 아래를 넣는다.
   - 도구 목록
   - Read-before-Edit 규칙
   - CLAUDE.md 주입 방식(Claude Code가 "OVERRIDE" 문구로 감싼다)
   - StructuredOutput round
   - effort 요청 값

## 캐시와 순서 통제

- 첫 호출은 시스템 프롬프트와 도구 정의의 캐시 쓰기 비용을 낸다. AB/BA 순서만으로는 이 비용이 한 조건에 붙을 수 있다.
- 모델마다 워밍업 1회를 먼저 돌리고 결과에서 뺀다(`--warmup`).
- 실행은 순서대로 한다. 동시에 돌리지 않는다. 시간 지표를 지키기 위해서다.
- 캐시 TTL은 5분 기준으로 본다. 쉬는 시간이 5분을 넘으면 워밍업을 다시 한다.
  - 파일럿의 cache write는 1시간 TTL(`ephemeral_1h`)로 잡혔다.
  - 1시간 기준은 run마다 `cache_creation_1h_input_tokens`로 확인될 때만 쓴다.
- cold 기준: 그 모델 warm run의 cache write 중앙값의 2배를 넘는 run이다. cold run은 빼지 않는다. 민감도 분석에 쓴다.
  - 측정 뒤 바꿈(AI 시니어 합의): 이 기준은 run 안 모든 호출의 cache write 합을 본다. 그래서 교정 호출과 큰 시나리오를 cold로 잡았다. 캐시를 놓친 run이 아니었다.
  - 새 기준: 첫 호출의 cache read가 그 모델 첫 호출 cache read 중앙값의 절반보다 작은 run이다.
  - 두 기준의 결과를 모두 결과 README에 적는다.
- 시드와 temperature는 통제하지 못한다. 이 한계를 결과에 적는다.

## 반복 수와 판정(측정 전에 고정)

시나리오 하나 안에서 쌍 비율이 ±30%씩 흔들린다. 3쌍의 95% 구간은 약 ±0.28(log)이다. 이 구간으로는 35%보다 작은 효과를 구분하지 못한다. 그래서 Codex의 3쌍보다 많이 돌린다. 쌍 수는 짝수로 한다. 그래야 두 순서(BC, CB)가 같은 수가 된다.

| 벤치마크 | 쌍 수 | 판정 |
| --- | --- | --- |
| Retrieval batching | haiku·opus 시나리오 4개 × 6쌍, sonnet 시나리오 4개 × 10쌍 | 쌍별 log 비율 중앙값, 층별 sign-flip permutation, 층화 bootstrap 95% 구간, 정답·원문 관찰 수 |
| Work A/B | 모델별 시나리오 6개 × 4쌍(방향), sonnet은 10쌍 strict(강한 주장) | 기존 계약 그대로 |
| Parallel A/B | 모델별 `shadow`(1쌍 × 3 family) 뒤 `final`(3쌍 × 3 family) | 기존 v10 계약 그대로 |

- 시나리오 하나에 3~6쌍이면 bootstrap 재표본의 종류가 적다. 그래서 층별 판정은 정확 sign-flip permutation으로 하고, 층을 합친 판정은 층화 bootstrap으로 한다.
- 실패 run은 버리지 않고 남긴다. 다시 돌리지 않는다.
- 고정 항목: Claude Code 버전, 모델 ID, 프롬프트, 도구 목록, effort, 순서, 측정 날짜. Retrieval harness는 측정 중 Claude Code 버전이 바뀌면 멈춘다. 그때까지의 결과는 `results.json`에 남긴다. Work A/B와 Parallel A/B는 run마다 init의 버전을 기록한다. 분석 단계에서 버전이 하나인지 확인한다.
- Work A/B Claude 실행기는 동기 호출(`spawnSync`)이다. 시간이 넘으면 `claude` 프로세스만 끝낸다. Bash 도구가 띄운 손자 프로세스는 남을 수 있다. 확인하지 않은 위험이 있다. 손자 프로세스가 stdout pipe를 잡고 있으면 `spawnSync`가 timeout 뒤에도 돌아오지 않을 수 있다. 측정 중 Work A/B 호출이 timeout을 넘겨 멈추면 이 원인을 먼저 본다. Parallel A/B와 `agent-exec`는 process group 전체를 끝낸다.

## 기록 항목

run마다 아래를 남긴다. Retrieval harness는 `summaries/`와 `raw/`에 쓴다. Work A/B는 `agent_runs`에, Parallel A/B는 `agent_run`에 쓴다.

- 원본 `stream-json`(Retrieval harness, `--raw-stream-file`)
- init: 모델, 도구, MCP 수, 플러그인, 권한 모드, CLI 버전, `apiKeySource`
- usage: Codex 호환 4개 필드, uncached input, cache write(5분·1시간), cache read, cost, 모델별 usage
  - 토큰 합계는 모델별 usage의 합이다. 5분·1시간 cache write 나누기는 주 모델의 `result.usage`에서만 나온다. 보조 모델 호출이 있으면 두 값이 맞지 않을 수 있다.
- `num_turns`, `duration_api_ms`, `service_tier`, 도구 호출 수, StructuredOutput 호출 수, 거부된 도구 이름, system 이벤트 subtype별 개수(`compact_boundary` 등)
- 요청 모델과 init 모델이 다르거나, 과금된 모델 목록에 요청 모델이 없거나, init이 없으면 그 run은 실패로 처리한다.

## 파일럿

주의: 파일럿 결과는 실행기 동작 확인용이다. 효과 주장에 쓰지 않는다.
- 쌍이 시나리오마다 1개다.
- candidate가 항상 두 번째로 실행되었다. 그래서 순서 효과가 섞여 있다.
- 결과는 공개하지 않는다.

### Retrieval batching(2026-12-07, Claude Code 2.1.337)

조건:
- 시나리오 4개 × 1쌍.
- 모델마다 워밍업 1회를 돌리고 결과에서 뺐다.
- effort는 high로 두었다.
- 정책 원문 위에 CLAUDE.md `@AGENTS.md`를 두었다.
- 검색 엔진은 anamnesis 1.24.3으로 고정했다.

| 모델 | 정답 | 원문 관찰 | 실행당 평균 total | 실행당 평균 시간 | 실행당 평균 비용 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `claude-haiku-5-5` | 8/8 | 7/8 | 62.6k | 11.6초 | $0.0027 |
| `claude-sonnet-5-5` | 8/8 | 8/8 | 43.9k | 9.5초 | $0.037 |
| `claude-opus-5-5` | 8/8 | 8/8 | 43.3k | 11.2초 | $0.072 |

평균은 워밍업을 넣은 9회의 평균이다. 9회 실행 시간은 모델마다 85~104초였다.

관찰:

- 사용자 CLAUDE.md, hook, MCP는 들어오지 않았다. init에는 내장 플러그인만 있었다. `apiKeySource`는 `none`(OAuth)이었다.
- 실행 하나의 cache write는 4.5k~7.7k였다. 모두 1시간 TTL로 잡혔다.
- haiku missing-evidence candidate는 원문을 읽지 않았다. query 결과만 보고 답했다. 정답은 맞았지만, 정책 위반으로 따로 센다.
- sonnet known-edit에서 baseline은 Bash `cat`으로 파일 여러 개를 한 번에 읽었다. candidate는 Read 도구로 파일을 하나씩 읽었다. 그래서 tool round가 늘었다(3→5). 쌍 비율은 +37.9%였다. Codex에서는 −27.8%였다.
  - 확인하지 않은 가설이 있다. 같은 정책이라도 Claude의 도구 구성에서는 batching 효과가 다르게 나올 수 있다.
  - 전체 측정에서 `num_turns`와 도구 호출 수로 확인한다.

### Work A/B smoke(haiku)

조건: `perfect-handoff` × 3쌍. 계획한 호출은 6회, 실제 호출은 9회였다. Work 끔 조건에서 교정 turn이 3회 더 들었다.

결과:
- 실행 성공은 100%였다.
- 두 조건 모두 status recall이 100%였다.
- Work 켬의 total은 −50.2%, 시간은 −54.4%였다.
- 호출당 평균 total은 17.9k였다. 9회 전체 비용은 $0.0125였다.

Codex Luna와 방향이 같다. 하지만 3쌍, 시나리오 1개뿐이다. 그래서 효과 주장에는 쓰지 않는다.

### Parallel A/B smoke(haiku, legacy `--runs=3`)

결과:
- model stage 24개 모두 성공했다. 프로토콜과 출력 schema도 모두 맞았다.
- child·reviewer의 금지 도구 호출은 0회였다.
- 판정은 `INCONCLUSIVE`였다. legacy 모드는 이 판정이 정상이다.
- stage당 평균 total은 11.1k였다. 24개 전체 비용은 $0.024, 전체 시간은 73초였다.

### 파일럿에서 고친 결함

- Claude Code는 `$schema`가 draft 2020-12인 JSON Schema를 거부한다("no schema with key or ref"). 이 때문에 Work A/B 호출이 모두 실패했다.
  - 실행기는 이제 `$schema` 키만 빼고 넘긴다. 나머지 키워드는 draft와 관계없다.
  - 실패 요약에 stderr 끝부분을 남긴다.

## 전체 측정 추정

추정 근거:
- 파일럿과 smoke의 실측 값을 쓴다.
- sonnet·opus의 Work·Parallel 값은 Retrieval 파일럿의 모델 간 비율로 환산한다. 실행당 total은 haiku의 약 0.70배, 비용은 sonnet 약 14배, opus 약 27배다.
- Work A/B는 교정 turn 때문에 호출이 계획보다 약 1.25배 많다고 둔다.
- 큰 시나리오(`requirement-scale-100`)가 있다. 그래서 토큰 합계에 1.5배 여유를 둔다.

| 모델 | 벤치마크 | 실행 수 | 토큰(여유 전) | 시간 | 비용 추정 |
| --- | --- | ---: | ---: | ---: | ---: |
| haiku | Retrieval 6쌍 | 49 | 3.1M | 10분 | $0.13 |
| haiku | Work A/B 4쌍 | 약 60 | 1.1M | 7분 | $0.08 |
| haiku | Parallel shadow+final | 96 stage | 1.1M | 5분 | $0.10 |
| **haiku 합계** | | **약 205** | **5.2M(여유 포함 7.8M)** | **약 22분** | **약 $0.3** |
| sonnet | Retrieval 10쌍 | 81 | 3.6M | 13분 | $3.0 |
| sonnet | Work A/B 10쌍 strict | 약 150 | 1.9M | 14분 | $2.9 |
| sonnet | Parallel shadow+final | 96 stage | 0.8M | 4분 | $1.3 |
| **sonnet 합계** | | **약 327** | **6.2M(여유 포함 9.3M)** | **약 31분** | **약 $7** |
| opus | Retrieval 6쌍 | 49 | 2.1M | 9분 | $3.5 |
| opus | Work A/B 4쌍 | 약 60 | 0.8M | 7분 | $2.3 |
| opus | Parallel shadow+final | 96 stage | 0.8M | 5분 | $2.6 |
| **opus 합계** | | **약 205** | **3.6M(여유 포함 5.4M)** | **약 21분** | **약 $8** |

- 세 모델 합계는 실행 약 740회, 토큰 약 15M(여유 포함 약 22M), 순수 실행 시간 약 75분이다.
- 워밍업, 5분 넘는 쉬는 시간 뒤의 재워밍업, Parallel `final`의 커밋·깨끗한 worktree 준비 시간은 넣지 않았다.
- 비용은 Claude Code가 계산한 정가 추정이다. 구독 계정에서는 청구액이 아니라 사용 한도를 쓴다.

## 2단계 결과(2026-12-08)

- 토큰(`CLAUDE_CODE_OAUTH_TOKEN`) 없이 기존 로그인으로 한 번에 하나씩 실행했다. 측정 뒤 사용자 history, file-history, `.claude.json`에 fixture 흔적이 없었다.
- 실제 비용은 $13.74, 토큰은 14.47M이다. Parallel A/B를 뺀 추정은 $11.91이었다.
- Work A/B는 세 모델 모두 계약을 통과했다. sonnet strict total −44.1%, cost −40.7%다.
- Retrieval batching은 세 모델 모두 전체 효과가 없었다. missing-evidence만 sonnet −19.2%, opus −18.8%였다.
- 측정 뒤 바꾼 판정 규칙(AI 시니어 합의):
  - Retrieval 시나리오 값을 쌍별 log 비율 중앙값에서 기하 평균으로 바꾸었다. 이유: 쌍이 두 덩어리로 나뉜 시나리오에서는 중앙값이 어느 덩어리도 대표하지 못한다. 결과 README에 두 값을 함께 적는다.
  - cold 기준을 바꾸었다(위 "캐시와 순서 통제" 참고).
- 모든 호출에 Claude Code 실행 파일에 든 내장 플러그인 4개가 로드되었다. 사용자 플러그인은 로드되지 않았다.
- 자세한 해석과 한계는 결과 README에 있다.

## 2단계 할 일(계획 당시 기록)

1. 사용자가 `claude setup-token`으로 토큰을 만든다. 실행 환경에 `CLAUDE_CODE_OAUTH_TOKEN`으로 넣는다.
2. 측정 전에 판정 기준과 반복 수를 고정 기록에 남긴다.
3. 전체 측정을 이 순서로 돌린다.
   1. Work A/B sonnet
   2. Work A/B haiku·opus
   3. Retrieval batching
   4. Parallel A/B
4. 분석 스크립트를 만든다. 내용: 쌍별 log 비율, sign-flip permutation, 층화 bootstrap, cold 표시, Δtotal·`num_turns` 표.
5. README에 Claude 표를 Codex 표와 따로 더한다. 하네스 설정표를 함께 둔다.
6. Instruction-efficiency의 Claude 대응 방법(압축 제어)을 따로 설계한다.
