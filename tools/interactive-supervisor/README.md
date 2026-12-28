# 같은 터미널에서 CLI를 이어 쓰는 Supervisor

Windows 대화형 CLI용 추가 도구다. 기존 headless `supervisor/`를 재사용 가능한 설정 검증·추출 모듈 외에는 바꾸지 않는다. Node 표준 라이브러리와 Windows .NET Framework WPF를 사용한다. npm 설치가 필요 없다.

## 켜고 끄기 — `sup-claude`·`sup-codex`

한 번만: `command` 폴더를 사용자 PATH 에 넣는다. 묻고 넣으며 `-Uninstall` 로 되돌린다. `~/.claude`·`~/.codex` 는 안 건드린다.

```powershell
# 압축 푼 폴더에서
& .\tools\interactive-supervisor\Install-Command.ps1
```

새 PowerShell 의 작업 폴더에서:

| 명령 | 하는 일 |
|---|---|
| `sup-claude [할 일]` | Claude 먼저 → Codex. 실제 기준값과 오버레이로 시작 |
| `sup-codex [할 일]` | Codex 먼저 → Claude. 같은 시작 옵션을 받음 |
| `sup-claude -Help`·`sup-codex -Help` | 시작 옵션 도움말 |
| `sup`·`sup "할 일"` | 시작하지 않고 두 시작 명령을 안내 |
| `sup off` | 자동 전환과 오버레이만 끈다. CLI 는 그대로 |
| `sup quit` | CLI 까지 정상 종료. 응답이 끝나고 조용할 때 `/exit` 를 보낸다. 작업 중엔 안 끊고, 입력창에 쓰던 글이 있을 수 있으면 첫 번엔 안 보낸다. **한 번 더 누르면** 무엇 때문에 보류됐든 끝낸다 — 화면에 보이는 글은 지우고(어디에도 안 옮김), 백그라운드 작업은 끊는다. 권한·선택 창이 열려 있으면 그대로 기다린다(사람이 닫는다) |
| `sup status` | 켜진 실행을 보여 준다 |
| `sup captures` | 보존 기간이 지나 지울 화면 캡처 목록만 보여 준다. 지우지 않는다 |

`off`·`quit`·`status` 는 CLI 가 터미널을 차지하므로 다른 터미널에서 친다. 켜진 실행이 하나면 그것, 여럿이면 그 작업 폴더의 것을 고른다.
오버레이 위쪽 막대에도 같은 두 버튼(**자동 전환·오버레이 끄기**, **CLI까지 정상 종료**)과, 켜져 있는지·자동 전환이 켜져 있는지를 말하는 줄이 늘 있다.
PowerShell 에서 `sv` 는 `Set-Variable` 의 기본 별칭이라 이름을 `sup` 으로 했다.

**경고받은 턴 (11-04, KB B32).** 경고선에서 Claude·Codex는 "지금 단계만 끝내고 턴을 끝내라"는 경고를 받는다(PostToolUse 훅, 턴·level마다 한 번; level 1 뒤 전환 기준의 level 2에서 한 번 더). 그 턴이 끝나면 기준 아래여도 그 턴 끝에서 넘긴다 — 카운트다운·키 취소·입력 잠금·백그라운드 대기는 기준을 넘은 턴과 똑같다. 기준값은 경고가 못 간 턴을 위한 "늦어도 여기서" 선이다. 경고를 보낸 때(`usage-warning`)와 넘긴 때(`auto-exit-request` 의 `usage`·`warning`)의 사용량이 `events.jsonl` 에 남는다. 앞 턴의 경고는 다음 턴으로 안 넘어간다. Codex도 실행별 PostToolUse 훅으로 같은 경고를 받으며 같은 턴·level의 동시 호출은 중복을 막는다.

**화면 캡처 보존 (11-10).** run 이 남기는 것 중 중계기 화면 캡처(`child-N\pty\output.ansi`)가 가장 크다. `config/backends.json` 맨 위 `interactive.capture_retention`(`enabled`, `days` 기본 7)을 켜면, sup 이 시작할 때 한 번 끝난 지 N일 지난 run 의 그 파일만 지운다. events·signals·인계·state 는 남는다. `runtime\sessions` 안에서 run 폴더 이름 형식(`yyyyMMdd-HHmmss-8자리`)에 맞는 것만 보고, 살아 있는 run 과 끝난 시각을 모르는 run(state.json·events.jsonl 둘 다 없음)은 건너뛴다. **기본은 꺼짐** — 기존 run 에 처음 켜는 건 사용자가 정한다. 켜기 전에 `sup captures` 로 목록을 본다. 시험이 되돌려 보는 실물 캡처는 11-11 부터 `fixtures/captures/` 의 사본을 읽는다 — 보존 정리가 `runtimesessions` 를 지워도 시험은 그대로 돈다.

**실제 기준값**은 `config/backends.json` 의 백엔드마다 있는 `interactive` 칸(분수)이다(11-04 결정, KB B32·B34). headless 의 `probe.threshold` 는 v0.1 과 같이 얼려 두고 sup 은 안 읽는다. 지금 Claude·Codex 둘 다 5시간 95%·주간 98%, 경고선 5시간 92%·주간 96%. Codex 5시간 줄은 사용량 RPC 가 300분 창을 줄 때만 쓰고, 안 주면 주간만 본다. `interactive` 칸이 없는 백엔드는 기준이 없어 그 차례에는 자동 전환을 안 한다(상태 줄이 그렇게 말한다). 칸이 틀리면 시작 전에 멈춘다.

`sup-codex`도 경고선에서 훅 경고를 전달하고 그 턴이 끝나면 같은 전환 규칙을 따른다. 기준값(주간 98%, RPC가 300분 창을 주면 95%)에서 전환을 판단한다. native PID 자손 중 첫 턴 기준보다 새로 살아 있는 프로세스를 센다. Codex 프로필의 접두어 규칙으로 루트 직계 자식의 이미지 이름에서 경로·대소문자·끝 .exe를 정규화해 codex- 도우미와 그 직계 conhost를 제외한다. 도우미 밑의 다른 자손은 계속 센다. 첫 턴 전 기준 목록에 있던 루트 직계 MCP 부모(pid+시작 시각 동일) 아래에서 새로 생긴 node_repl과 그 직계 conhost는 Codex 프로필의 이름 목록으로 제외한다. 그 아래의 다른 자손과 목록 밖 이름은 계속 센다. CPU 불변만으로 일반 프로세스를 제외하지 않는다. 어댑터 목록의 셸은 conhost 외 자식이 없고 2초 간격 CPU가 같을 때 셸과 그 conhost를 제외한다. CPU를 못 읽으면 센다. rollout에서 반환 session_id와 종료를 짝지어 확실히 미완료인 명령은 수와 무관하게 보류한다. 짝짓기 모름은 이 추가 확인만 건너뛴다. 0개일 때 잠금 뒤 재조회하고 전환한다. 읽기 실패는 background-unread, 살아 있는 작업은 background-running이다. 조용한 동안 30초마다 재조회해 CPU 표본과 잠금 재확인 시간을 확보한다. proc-snapshot에는 start·end·locked, new_live와 새 프로세스별 이름·부모 이름·깊이·자식 유무·CPU 두 표본·간격·셈 포함 여부가 남는다. 명령줄은 길이·해시만 남긴다. 각 항목에 helper·tool_part를 기록하고 counted는 idle_shell·helper·tool_part가 모두 false인 경우다. 같은 턴·stop의 재조회 중에는 직전 running만 유지하며 ready는 유지하지 않는다. 화면에는 세는 이미지 이름을 최대 2개 보인다. Claude는 Stop 훅 판단을 유지하며 /ps와 quit은 바꾸지 않는다.

실물 확인: 신뢰한 시험 폴더에서 (가) `sup-codex -Threshold 0` → 짧은 작업 → Claude로 전환. (나) 같은 명령에서 node 둘(90초·180초)을 터미널 도구로 남김 → 둘 다 끝난 뒤 1분 안에 전환. (라) `sup-claude -Threshold 0 -ReturnAt 3` → Claude→Codex→Claude. (바) `sup-codex` 기본 기준에서 짧은 작업 → Codex 유지. proc-snapshot의 end·locked에서 쉬는 셸·conhost는 counted:false, node가 남으면 new_live>0, 모두 끝나면 new_live:0이어야 한다. Start-Process로 분리한 node는 자손이 아니며 세지 않는다.

모델과 추론 정도는 사용자가 정한다. sup은 모델·추론 인자를 넘기지 않으며, 입력창·창 판정은 상태 줄의 모델·추론 이름을 보지 않는다. 실제 캡처의 그 글자만 바꿔 판정이 같은지 시험한다.

Codex도 첫 시작부터 기존 `.sup` 진행 기록 절차를 받도록 `-c developer_instructions` 인자를 구성한다. Claude의 절차 문구·SessionStart 경로는 그대로다. Codex에는 아직 없는 사용량 경고를 약속하는 줄을 붙이지 않는다. `startup-guide` 이벤트는 인자를 구성했다는 기록이며 모델 수신 증거는 아니다. 실제 전달은 [추정 — 사람 실물 확인]: `sup-codex`로 여러 단계 작업을 주고 `.sup/plan.json`을 먼저 쓰는지 본다. 사용자·전역 설정 파일은 바꾸지 않는다.

오버레이에 Claude·Codex 각각의 마지막 사용량과 풀리는 날짜·시각을 보인다. 지난 run의 Claude 값도 읽으며, 24시간이 지나면 `낡은 값`으로 표시한다 [정한 값]. 지난 창은 현재 사용량을 모른다고 보인다. Codex가 300분 창을 주지 않으면 `5시간: 정보 없음`이다. 기존 전환 판단은 그대로다.

돌아갈 대상은 그 run 체인의 첫 AI다. 첫 AI 차례에서는 돌아가기 판단을 하지 않는다. Claude가 첫 AI면 5시간 해제·주간 98% 아래, Codex가 첫 AI면 RPC 주간 여유와 제공된 5시간 창의 여유를 본다. return-decision ready → 같은 카운트다운(사람 턴 10초·키로 취소, 무인 3초) → 잠금 → 백그라운드 재확인 → /exit → 대화 인계 순서다. 돌아간 첫 새 값이 이미 기준 이상이면 한 번 bounce하고 같은 창의 재왕복을 막는다. 둘 다 막히면 턴 끝에서 기다린다.

시험용 `-ReturnAt 분`은 두 시작 명령에서 받으며 첫 AI가 사용량 때문에 넘어간 뒤 N분에 창이 풀린 것으로 친다. 첫 떠남에만 적용하며, 떠나기 전 test_at은 null이다. 돌아온 뒤 다시 떠나면 시험 시계를 적용하지 않는다. 주간 조건은 그대로다. 신뢰한 폴더에서 `sup-claude -Threshold 0 -ReturnAt 3` → Claude→Codex → 넘어간 뒤 3분이 지난 Codex 턴 끝에 Claude로 돌아가는지 본다. `handoff-2.md`에는 Codex 대화와 기존 `.sup` 기록이 있어야 하며 `<environment_context>`·developer 글·도구 줄은 없어야 한다. 첫 새 Claude 값이 시험 기준 0% 이상이므로 이 시험에서는 한 번 다시 Codex로 넘긴 뒤 같은 창의 재왕복을 막는 것도 볼 수 있다.

신뢰 창을 비롯해 화면에서 읽은 선택 창·메뉴에 답한 키는 사람 입력으로 세지 않는다. 화면 출력에 붙인 중계기 키 순서로 기준점을 잡는다. `-PromptFile` 첫 지시 앞에서 창에만 답했다면 10초 사람 턴 카운트다운이 붙지 않는다. 창이 닫힌 뒤 직접 보낸 턴은 기존 카운트다운을 쓴다.

시작 전에 작업 폴더·파일·CLI 실행 파일·시작 순서·설정을 점검하고, 하나라도 틀리면 오버레이를 띄우지 않고 멈춘다. 확인한 판이면 그대로 시작하고, 새 판은 표지 지문이 맞을 때만 시작한다(아래). 오버레이는 시작 스크립트가 끝나면(실행이 끝나면) 스스로 닫힌다. 중계기·오버레이는 소스 해시 이름으로 빌드해 소스가 바뀌면 다시 빌드한다.

시작 순서는 명령이 정한다. `config/presets.json`·`runtime/presets.json`은 읽지 않는다. 기존 파일은 보관한다. npm 설치 경로의 native Claude Code/Codex를 자동 탐색한다. 다른 위치는 `Start-Interactive.ps1` 의 `-ClaudeExecutable`과 `-CodexExecutable`로 직접 지정한다. 실물로 확인한 버전 목록은 `cli-adapters.mjs` 의 `versions.verified` 다(지금 Claude Code 2.1.281, Codex 0.163.0·0.164.0·0.167.0). 목록 밖 판은 가장 최근 확인한 판의 `fingerprints/<CLI>-<판>.json`과 비교한다. 같으면 **자동 검사 통과**로 자동 전환을 켜고 events의 `fingerprint-check`와 오버레이 한 줄로 알린다. 결과는 실행 파일 내용·기준 지문·읽기 규칙이 같을 때 재사용한다. 다르거나 기준 지문이 없으면 시작하지 않고 달라진 표지를 보여 준다. **CLI는 직접 쓰면 된다.** 시험할 때만 `sup-claude -AllowUnverified` 또는 `sup-codex -AllowUnverified`로 이번 실행을 허용한다. macOS·Linux 는 CLI 화면 실물 확인 전이라 이 옵션으로도 자동 전환이 켜지지 않는다. 넘길 때는 다른 터미널에서 `sup switch`. 사람의 실물 확인 목록은 자동으로 늘리지 않는다. 실행 중 보고한 판이 달라지면 기존 자동 검사 결과를 재사용하지 않고 전환을 막는다. Codex 사용량 읽기가 시작부터 안 되면 사용량 없음으로 보이고 그 Codex 차례의 자동 전환만 꺼진다.

PATH에 기존 `command` 폴더가 있으면 재설치 없이 두 새 명령이 보인다. `Get-Command sup-claude,sup-codex,sup`으로 확인한다. 홈 폴더·드라이브 루트는 시작 불가다. 위치 인자 `quit.`·`status` 같은 관리 명령은 차단하며, 첫 지시로 보내려면 `-Prompt`로 명시한다.

지문이 같아도 시간·동작이 같다는 보장은 없다. 입력창 전체 모양은 정적으로 증명할 수 없고, 제목 뒤 문자열에는 이웃 문구도 섞인다. 모르는 화면이면 상태를 모름으로 보고 안 넘긴다(C1). 0.164.0 실행 파일이 없어 그 판 지문은 만들지 못했다.

**설치 점검 — CLI 쪽에서 한 번 골라 두면 sup 이 덜 멈추는 것.** sup 은 CLI 가 띄우는 선택 창에 대신 답하지 않는다(사람이 고른다). 떠 있는 동안 전환·종료는 그 창 이름으로 기다리고 오버레이가 고르라고 말한다.
- Claude: 메시지가 표시(flag)되면 모델을 바꿀지 묻는 창 — `/config` 의 "Switch models when a message is flagged" 를 Switch automatically 로(전역 `switchModelsOnFlag: true`, KB B28.5). 이 기계는 이미 그렇다.
- Codex 0.167.0: 턴 끝에 사용량이 높으면 "Approaching rate limits / Switch to … for lower credit usage?" 창이 뜬다(events `cli-prompt model-switch-prompt`). 한 번 **3. Keep current model (never show again)** 을 골라 두면 다시 안 뜬다 [추정 — 저장되는지 실물 미확인, KB 미결].

고급 옵션: `-Manual`(자동 전환 없이, 옛 기본), `-Demo`(모델을 부르지 않는 화면·전환 데모), `-NoOverlay`, `-TaskFile .\현재작업.md`(다음 AI 에 넘길 현재 작업, 64 KiB 이내), `-Project DIR`.
`Start-Interactive.ps1`·`Start-Supervisor.cmd`·`Start-Demo.cmd` 도 그대로 쓸 수 있다. 스크립트 실행이 OS 정책으로 막히면 정책을 우회하지 말고 해당 정책을 확인한다.

## 사용 순서

1. 기존처럼 터미널에서 AI와 대화한다. 상단 막대는 현재/다음 AI와 유효한 사용량, 자동 전환 상태를 표시한다.
2. 기준을 넘고 응답이 정상으로 끝나 화면이 3초 조용하면 `/exit`를 보내고, 실제 정상 종료(code 0)를 확인한 뒤 인계 문서를 만들어 다음 CLI를 같은 터미널에 연다.
3. 손으로 넘기려면 사이드바에서 **다음 AI로 전환 요청**을 누르고 현재 CLI에 `/exit`를 입력한다.
4. 다음 CLI는 인계 문서를 읽고 현재 작업을 이어간다. 인계 문서는 추린 기록이므로 실제 파일을 다시 확인해야 한다.

정상 Stop hook만으로 다음 CLI를 실행하지 않는다. 강제 kill은 정상 전환 절차에 없다. CLI가 비정상 종료하면 다음 AI를 실행하지 않는다.

## 낮은 임계값으로 시험

시험과 실제의 차이는 임계값뿐이다.

```powershell
sup-claude -Project <시험폴더> -Threshold 0 -PromptFile <짧은첫지시.txt> -TaskFile <인계할작업.md>
```

사용량이 기준 이상(또는 그 턴에 사용량 경고를 받음 — 아래), 현재 세션 정상 응답 완료, 출력 3초 안정, 다음 AI가 있을 때 `/exit`와 Enter를 나눠 보낸다. native 프로세스의 실제 종료 코드 0을 기다린 뒤 인계한다. 자동 전환은 턴 단위로 꺼진다. 사람이 Enter 로 보낸 턴이면 응답이 끝난 때(Stop)부터 오버레이가 10초를 센다. 3초 조용함은 그 10초 안에서 겹쳐 세고, 10초가 끝났는데 화면이 아직 움직이면 조용해질 때까지만 더 기다린다(KB B29.3) — 그사이 키를 누르면 그 턴은 취소. 제출 뒤 키가 있었던 턴(쓰다 만 글, 선택 창에 키로 답함)은 넘기지 않고, 다음에 Enter 로 보낸 턴부터 다시 켜진다. 키를 한 번도 안 친 CLI 는 카운트다운 없이 넘긴다. 시작 전에 쌓여 있던 입력은 CLI 로 안 보내고 버린다. 턴이 백그라운드 작업을 남기고 끝나면(Stop 의 `background_tasks`) 그 작업이 끝나 깨어난 턴이 끝날 때까지 최대 30분 기다린다 — `sup quit` 도 같다. 사용량 창 하나가 100% 면 안 기다리고 넘기며, 인계 문서에 끊긴 작업 수만 적는다. 마우스 이동·클릭·휠, 창 포커스, 터미널 응답, 키 뗌·보조키만 누름은 해제하지 않는다. 처음 해제한 입력의 종류와 시각, 판단 이유가 바뀔 때마다 `events.jsonl`에 남는다(내용은 안 남김). Claude Code fullscreen 화면에서는 권한 창을 마우스로 클릭해 답할 수 있고, 그 클릭은 자동 전환을 끄지 않는다. 마지막 AI는 입력 대기로 남는다.

2026-10-18 이 PC에서 두 방향의 짧은 실물 응답·파일 인계까지 확인했다. 도구가 실행 중인 장기 무인 작업을 위한 기능은 아직 검증하지 않았다. 통제된 시험의 조건·실패 시 동작은 [EXPERIMENT.md](EXPERIMENT.md)를 따른다. 0%는 시험값이며 기본 설정을 바꾸지 않는다.

프리셋 편집 칸은 뺐다. 사이드바에는 시작 순서(Claude 먼저·Codex 먼저), 수동 전환·취소·종료를 둔다. 프리셋 코드와 파일은 AI가 셋 이상일 때 되살릴 자리로 보관한다. 저장소 시험은 보관 코드의 검증으로 계속 돈다(삭제·건너뛰기 없음).

상단과 사이드바 제목을 끌면 위치가 바뀐다. 항상 위·위치 고정·위치·사이드바 표시를 저장한다. `Ctrl+Alt+S`로 사이드바를 표시/숨긴다. 닫기는 화면만 닫는다. 혼합 DPI·다중 모니터 실측은 남아 있다.

## 상태와 명령 계약

각 실행은 새 폴더를 만들고, `state.json`에 heartbeat·실행 ID·세대·프로세스 생존·관측 상태를 쓴다. 기본 실행은 stdin/stdout을 자식에게 상속하고, 자동 전환 시험은 동일 터미널과 native ConPTY 사이에서 중계한다. 공통 순수 상태 머신은 업체 이름을 판단하지 않는다. 업체별 관측은 `providers.mjs`에서 처리한다.

- `commands/<UUID>.json` → 같은 UUID의 `receipts/` 결과. 실행 ID와 세대가 다르면 거부한다.
- `switch`, `cancel`, `quit`, `auto-off`, `away`만 받는다. 처리한 명령은 다시 실행하지 않는다.
- heartbeat 5초 초과면 연결을 끊긴 것으로 보인다. 전환 판단은 관측 90초 초과/리셋 경과 시 값을 쓰지 않는다. 별도 마지막 값 표시는 낡음·지난 창을 밝힌다. 없는 창은 0%로 채우지 않는다.
- Codex 계정 사용량은 공식 app-server 읽기 전용 RPC에서 얻는다. 대화 이벤트는 로컬 rollout을 읽고(버전과 상관없이 모은다) 실행 폴더·시작 시각·세션을 확인한다. 첫 입력 전에는 사용량만 확인될 수 있다.
- Claude는 실행별 statusLine/hooks로 현재 세션만 관측한다. 원본 메시지/인증정보는 신호 로그에 저장하지 않는다.
- `events.jsonl`은 실제 spawn/exit/인계/명령 순서를 남긴다. `handoff-*.md`에는 대화 발췌가 있으므로 개인 작업 기록처럼 취급한다.

기본 실행은 원격 포트·웹 쓰기 API를 열지 않는다. 상태 파일은 이 대화형 도구 전용이며 기존 headless Supervisor의 status/log 계약과 다르다.

## 원격 실물과 Serve

PC에서 `sup remote on -Origin https://노드.테일넷.ts.net`으로 켠다. Origin에는 끝 `/`·`/door/` 경로를 붙이지 않는다. 설치·Tailscale 설정은 사용자가 한다. 시험용 Serve는 두 foreground 터미널 대신 같은 background 설정에 두 경로를 넣는다.

```powershell
tailscale serve --bg --https=443 http://127.0.0.1:43128
tailscale serve --bg --https=443 --set-path=/door/ http://127.0.0.1:43127
tailscale serve status
```

status의 `/ → http://127.0.0.1:43128`, `/door/ → http://127.0.0.1:43127` 두 줄을 확인한다. 처음만 PC pair 뒤 폰 `/door/`에서 등록하고 로그인한다. 로그인 성공 뒤 문 포트는 닫힌다. 닫힌 `/door/`의 Tailscale 오류와 제어 연결 충돌은 다르다. 두 번째 탭 충돌 시험은 같은 쿠키의 `/` 탭으로 한다.

상단 연결 상태를 확인하고 away on 뒤 폰 입력·승인을 시험한다. 승인 선택 즉시 전체 버튼 비활성 → 확인 중 → 필요시 패스키 → 보내는 중 → CLI 영수증 뒤 반영됨 또는 실패/다시 시도가 보여야 한다.

일반 읽기는 탭 한 번이다. 그 밖의 일반 작업(분류 불명 포함)은 승인용 패스키를 실제 확인한 뒤 같은 통행증에서 10분 동안 탭만 받는다. git add·commit, node --test, 프로젝트 안 상대 경로 쓰기와 .sup/plan.json·progress.md 갱신도 이 유예 대상이다.

ALWAYS_FRESH인 git push(중간 옵션 포함: git -C x push)·모든 gh 실행(gh.exe·경로 포함)·삭제·설치·프로젝트 밖 쓰기는 매번 새 패스키를 요구한다. 읽기 gh도 매번 새 패스키를 받는다. 명령 전문의 위험 신호를 보수적으로 찾으며 하위 명령의 쓰기 여부를 골라내지 않는다.

offline만으로 승인 창을 거절하지 않는다. 패스키 중 화면을 끄거나 망이 끊겨도 원래 5분 만료까지 유지하고 복귀하면 자동 재접속한다. 재인증은 이 창을 줄이거나 늘리지 않는다. 원래 5분 무응답·통행증 만료/폐기는 같은 승인 창을 거절한다.

시험 뒤 PC에서 away off·remote off를 하고, 이번 시험용 설정만 있는 PC에서 사용자가 정리한다.

```powershell
tailscale serve reset
tailscale serve status
```

reset은 해당 PC의 Serve 설정 전체를 지우므로 다른 Serve 용도가 있으면 먼저 보존한다. [실물 절차](../../docs/design/v0.4-remote.md#⑧-실물-실행-명령)와 [공식 Serve 문서](https://tailscale.com/docs/reference/tailscale-cli/serve)를 참고한다. 입력·명령·토큰은 원격 감사 로그에 남기지 않는다.

## 명령행과 복구

```powershell
node .\tools\interactive-supervisor\cli.mjs status [--run <실행폴더>]
node .\tools\interactive-supervisor\cli.mjs off|quit [--run <실행폴더>]
node .\tools\interactive-supervisor\cli.mjs command --run <실행폴더> --type switch
```

프리셋 관리 명령(init·presets·restore·export)은 보관만 하고 실행하지 않는다. 시작은 `sup-claude`·`sup-codex`로 한다.

## 검증

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\tools\interactive-supervisor\Build-Pty.ps1
node --test .\tools\interactive-supervisor\*.test.mjs
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\tools\interactive-supervisor\Build-Overlay.ps1
npm test
```

시험·시작 도구의 overlay·PTY 빌드는 위 인자로 별도 PowerShell 프로세스에서 실행하며 영구 실행 정책은 바꾸지 않는다.

추가 도구의 독립 테스트와 기존 `test/` 집계는 별개다. 기존 테스트 통과만으로 대화형 전환 성공을 주장하지 않는다. 실제 양방향 CLI 실행 결과와 남은 검증은 추가 구현 기록에 적는다. `runtime/`에는 개인 세션·인계·레이아웃이 들어가며 Git에서 제외한다.
