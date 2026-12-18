# 주의할 점

설치하기 전에, 그리고 처음 쓰기 전에 읽는다. 설치는 [설치 설명서](guide-install.md), 쓰는 법은 [사용설명서](guide-usage.md).

---

## 사용량은 당신의 구독 한도에서 나간다

supervisor 는 **당신이 로그인한 Claude Code 와 Codex 를 대신 실행**한다. 따로 결제하지 않지만, 쓴 만큼
당신 계정의 한도가 줄어든다. Claude Code 는 `claude -p` 한 번에 5시간 창의 약 2%p 를 쓴 실측이 있다
(Pro 기준). 남은 양은 Claude Code 안에서 `/usage` 로 본다.

전환은 **한도를 늘려 주지 않는다.** 한 도구의 한도가 차기 전에 다른 도구로 넘길 뿐이다.

---

## API 키 환경 변수가 있으면 구독이 아니라 요금으로 나갈 수 있다

두 도구 모두 **환경 변수에 API 키가 있으면 로그인(구독) 대신 그 키를 쓸 수 있다.** 키를 쓰면 사용량이
구독 한도가 아니라 **쓴 만큼 요금**으로 나간다. 쓰기 전에 아래 변수가 **하나도 없는지** 확인한다.

| 도구 | 변수 |
|---|---|
| Claude Code | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX` |
| Codex | `OPENAI_API_KEY`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN` |

확인하는 명령 — **아무것도 안 나오면 된다.**

Windows (PowerShell):

```
Get-ChildItem Env: | Where-Object { $_.Name -match '^(ANTHROPIC_|CLAUDE_CODE_USE_|OPENAI_API_KEY$|CODEX_API_KEY$|CODEX_ACCESS_TOKEN$)' }
```

Mac:

```
env | grep -E '^(ANTHROPIC_|CLAUDE_CODE_USE_|OPENAI_API_KEY=|CODEX_API_KEY=|CODEX_ACCESS_TOKEN=)'
```

> 이 목록은 설치된 프로그램 안에서 이 이름들을 직접 찾아 확인했다(Claude Code 2.1.281, Codex 0.154.0).
> **각 변수가 정확히 어떤 조건에서 요금 쪽으로 바꾸는지까지는 확인하지 않았다.** 그래서 있으면 지우고 쓴다.
> supervisor 자신은 이 변수들을 만들지도 읽지도 않는다.

---

## 설치가 `~/.claude/settings.json` 을 바꾼다

Claude Code 의 사용자 설정 파일에 **훅 3개**를 더한다([설치 설명서 4절](guide-install.md#4-설치가-하는-일--무엇을-바꾸나)).
다른 설정과 남이 건 훅은 그대로 두고, 바꾸기 전에 백업을 남긴다.

**되돌리는 법** — 둘 중 하나:

1. `<설치 폴더>` 에서 `node tools/install-hooks.mjs --remove` — 이 설치가 건 훅만 걷는다. **이쪽을 권한다.**
2. 같은 폴더의 `settings.json.bak-<날짜시각>` 중 **설치 직전 것**을 `settings.json` 으로 되돌린다.
   설치 뒤에 Claude Code 설정을 바꿨다면 그 변경도 같이 사라진다.

훅은 supervisor 를 안 켰을 때도 Claude Code 를 쓸 때마다 돈다. 설치 폴더를 옮기거나 지우면 훅이 없는 파일을
부르게 되니, **먼저 `--remove` 로 걷고** 옮긴 곳에서 다시 설치한다.

---

## Codex 에는 Claude 훅이 안 걸린다

위험 명령을 막는 훅은 **Claude Code 전용**이다. Codex 로 넘어간 뒤에는 그 훅이 없다. Codex 를 막는 것은
Codex 자신의 장치뿐이다.

| Codex 를 막는 것 | 지금 상태 |
|---|---|
| **샌드박스** — Codex 가 실행하는 명령이 어디까지 쓸 수 있나 | 기본 설정이 안전 인자로 **`--sandbox workspace-write`** 를 준다(`config/backends.json` 의 `safety.args`) — 작업 폴더 안만 쓸 수 있다. 기본값에 맡기지 않는 이유: 읽기 전용이면 이어받은 Codex 가 파일을 못 써 인계가 조용히 헛돈다 |
| **Codex 명령 규칙** (`~/.codex/rules/*.rules`) | 당신의 Codex 설정이다. supervisor 는 안 건드린다. **규칙이 걸리는지는 Codex 가 실제로 띄우는 명령 모양에 달렸다** — 아래 |
| supervisor 의 watchdog (권한 거절이 3번 이어지면 그 도구를 뺀다) | **Codex 의 거절은 사실상 못 센다.** Claude Code 가 내는 거절 기록 모양만 알아본다 |

즉 **Codex 에게 맡기는 작업은 Claude Code 보다 막는 층이 얇다.** 작업 폴더를 git 으로 관리해야 하는 이유가
여기 있다.

### Codex 명령 규칙이 걸린다고 믿지 말 것

Windows 의 Codex 는 PowerShell 명령을 `C:\WINDOWS\System32\WindowsPowerShell\v1.0\powershell.exe -Command …` 처럼
**전체 경로로** 띄운다(09-27 개발 기계 실측, Codex 0.154.0). `powershell.exe -Command` 로 **시작하는** 모양으로 적은
규칙은 이 명령에 안 걸린다 — Codex 자체 검사(`codex execpolicy check`)에서 이름만 쓴 모양은 걸리고 전체 경로 모양은
아무 규칙에도 안 걸렸다. PowerShell 안에서 실행되는 명령(예: `uv add`)도 Codex 의 검사가 쪼개 보지 않는다.

| 그래서 | |
|---|---|
| supervisor 가 띄운 Codex | 작업 폴더 안에서 **묻지 않고** 읽고, 고치고, 명령을 실행한다 |
| 막는 것 | **샌드박스뿐이다** — 작업 폴더 밖 쓰기, 인터넷 |

규칙을 쓰려면 Codex 가 실제로 띄우는 모양(전체 경로)으로 적고 `codex execpolicy check` 로 확인한다. 그때 사람 없는
실행에서 확인 요청이 어떻게 처리되는지는 따로 봐야 한다 — 이 도구는 확인하지 않았다.

---

## 인계 문서에는 대화를 추린 기록이 들어간다

인계 문서(`handoffs\…\*.md`, [사용설명서 6절](guide-usage.md#6-인계-문서는-어디-있나))는 앞 도구와의 대화를 **규칙으로 추린
기록**이다. 원본은 아니지만 대화에 나온 **코드, 파일 경로, 명령, 붙여 넣은 내용**이 앞부분 그대로 들어 있다. 비밀번호나
키를 대화에 붙인 적이 있으면 거기에도 남는다. 남에게 보내거나 올리기 전에 열어 본다.

---

## 작업 폴더는 git 으로

AI 가 파일을 고치고 지운다. 잘못 고친 것을 되돌릴 수 있어야 한다.

- 작업 폴더는 **git 저장소**여야 한다(`git init`). 시작 전에 커밋해 둔다.
- `run`은 현재 작업 폴더부터 위로 `.git` 디렉터리·파일을 찾는다. 없으면 exit 2로 시작을 막는다.
  `--allow-no-git`은 이 검사만 생략한다. 첫 커밋 유무까지 검사하지는 않으니 커밋은 직접 확인한다.
- 끝나면 `git status` 와 `git diff` 로 무엇이 바뀌었는지 본다.
- 되돌릴 때: `git restore .` (아직 커밋 안 한 변경을 버린다 — 되돌릴 수 없으니 확인하고 친다).

---

## WSL 안에서는 쓰지 않는다

Windows 의 WSL(리눅스 창) 안에서 이 프로그램을 돌리면 `claude` 가 **Windows 쪽에 깐 Claude Code** 로
잡힌다(WSL 이 Windows 의 경로를 같이 보기 때문이다). 경로와 설정이 두 세계에 걸쳐 엉킨다. **Windows 에서는
PowerShell 에서 쓴다.**

---

## 알려진 문제

### 고쳤다

| 문제였던 것 | 지금 |
|---|---|
| npm 으로 깐 Codex·Claude Code 는 `.cmd` 껍데기뿐이라 supervisor 가 못 띄웠다(`ENOENT`) | 껍데기 안에서 실제로 부르는 파일을 찾아 **명령 창(cmd.exe)을 거치지 않고** 띄운다. 명령 창을 거치면 인계 문서 안의 `&` `|` `%` `"` 를 명령 창이 다시 해석해 명령이 깨지거나 다른 명령이 돌 수 있어서다 |
| 기본 설정의 Codex 에 `--json` 이 없어 15초 만에 "시작 못 함"으로 끊겼다 | 기본 설정에 `--json` 을 넣었다 |
| 긴 인계(6만 자)를 인자로 넘기면 Windows 명령줄 한도(32,767자)를 넘었다 | Claude Code 는 인계를 stdin 으로 받는다. 인자로 넘기는 백엔드는 띄우기 전에 길이를 재고 앞을 잘랐다고 적고 줄인다 |
| 자식을 끊은 뒤 끝났는지 안 보고 다음을 띄웠다 | 끝났는지 확인한 뒤에야 다음을 띄운다. 확인 못 하면 멈춘다 |

### 남은 것

| 문제 | 무엇이 일어나나 |
|---|---|
| Codex 명령 규칙이 안 걸린다 | 위 "Codex 명령 규칙이 걸린다고 믿지 말 것" |
| Codex 가 한참 조용할 때 | watchdog 이 Codex 의 거절을 못 세니, 막혀서 멈춰 있어도 supervisor 는 모른다. 사람이 모니터를 보고 끊는다([사용설명서 8절](guide-usage.md#8-흔한-문제와-해결)) |
| 넘기기 전 마무리 중 일을 다 끝낸 경우 | 그래도 다음 도구로 넘긴다. 다음 도구는 끝난 일을 "이어서 하라"는 인계를 받는다 |

---

## 확인된 것과 안 된 것

| | 상태 |
|---|---|
| 전환 순서 · 인계 · 모니터 (가짜 도구로) | **확인됨** — Windows · Linux |
| 설치 · 훅 차단 · 되돌리기 | **확인됨** — Windows · Linux |
| 위 API 키 변수 이름 | **확인됨** — 설치된 프로그램 안에서 이름을 찾았다. 요금 전환 조건은 미확인 |
| 진짜 Claude Code → 진짜 Codex 전환 | **09-26 판에서 한 번 확인됨**(Windows). 그 뒤 바뀐 판(안전 인자 설정, Claude 인계를 stdin 으로, 끊기 확인)은 **실물로 다시 확인하지 않았다** |
| Claude Code 가 첫 프롬프트를 stdin 으로 받는 것 | 공식 문서로만 확인. **실물 미확인** |
| Windows 에서 npm 판 도구 띄우기 | **확인됨** — `codex --version`, npm 판 `claude --version` 이 뜬다 |
| Codex 샌드박스 기본값 | 기본값에 안 맡긴다(`workspace-write` 명시). 기본값 자체는 **미확인** |
| Windows 에서 Ctrl+C·창 닫기로 끝낼 때 자식이 정리되는지 | **미확인** — 사람이 직접 눌러 봐야 한다. 강제 종료 뒤에는 자식이 같이 끝나는 것을 확인했다 |
| **Mac 전체** | **미확인** |
