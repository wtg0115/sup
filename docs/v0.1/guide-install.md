# 설치 설명서

이 문서만 보고 설치를 끝낼 수 있게 썼다. 명령은 회색 상자 안의 것을 **그대로 복사해서 붙이면 된다.**
각 단계 끝의 **"이렇게 나오면 성공"** 과 다르게 나오면 거기서 멈추고 그 화면을 그대로 남겨 둔다.

> 쓰기 전에 [주의할 점](guide-cautions.md)을 한 번 읽는다. 이 프로그램은 **당신의 구독 한도를 쓰고**,
> **Claude Code 설정 파일 하나를 바꾼다.**

---

## 0. 이게 뭔가

**supervisor** 는 AI 코딩 도구(Claude Code, Codex)를 대신 실행해 주는 프로그램이다. 하나가 사용
한도에 가까워지면 **다음 도구로 넘기고(전환), 하던 대화를 정리해 건네준다(인계).**

처음 나오는 말 몇 개:

| 말 | 뜻 |
|---|---|
| 터미널 | 명령을 글자로 치는 창. Windows 는 **PowerShell**, Mac 은 **터미널(Terminal.app)** |
| Node | 이 프로그램을 돌리는 실행기. 따로 설치한다 |
| 훅(hook) | Claude Code 가 명령을 실행하기 직전에 부르는 검사 프로그램. 위험한 명령을 막는다 |
| 백엔드 | 실제로 일하는 AI 도구. 여기서는 Claude Code 와 Codex |
| 설치 폴더 | 이 프로그램 파일을 풀어 둔 폴더. 아래에서 `<설치 폴더>` 라고 쓴 자리에 자기 경로를 넣는다 |

---

## 1. 미리 필요한 것

| 필요한 것 | Windows | Mac | 확인하는 명령 | 이렇게 나오면 성공 |
|---|---|---|---|---|
| **Node 22 이상** | nodejs.org 에서 설치 | nodejs.org 에서 설치 | `node -v` | `v22.` 이상으로 시작 (예: `v22.23.3`, `v24.15.0`) |
| **Claude Code**, 로그인까지 | 설치 후 `claude` 를 한 번 실행해 로그인 | 같음 | `claude --version` | `2.` 로 시작하는 버전 |
| **Codex**, 로그인까지 (Codex 로 넘길 때만) | `npm install -g @openai/codex` 후 `codex login` | 같음 | `codex login status` | `Logged in using ChatGPT` |
| **Git** | git-scm.com | 보통 이미 있음 (`xcode-select --install`) | `git --version` | `git version` 으로 시작 |

- 명령은 설치가 끝난 뒤 **새로 연 터미널**에서 친다. 이미 열려 있던 창은 새 설치를 모른다.
- Windows 에서 npm 으로 깐 도구(`claude.cmd`, `codex.cmd` 처럼 `.cmd` 로만 있는 것)도 된다. supervisor 가
  그 껍데기 안에서 실제로 부르는 파일을 찾아 **명령 창을 거치지 않고** 띄운다(09-26 확인: Codex 0.154.0,
  npm 판 Claude Code 2.1.281). 공식 설치 프로그램으로 깐 `claude.exe` 가 있으면 그걸 먼저 쓴다.
  둘을 같이 깔았으면 **판이 다를 수 있다** — PowerShell 에서 `where.exe claude` 로 무엇이 있는지 본다.

---

## 2. 받는 법

받은 zip 파일을 푼다.

**Windows** — 파일을 마우스 오른쪽 → **압축 풀기**. 풀린 폴더가 `<설치 폴더>` 다.

**Mac** — Finder 가 아니라 터미널에서 푼다. 실행 권한이 그대로 살아야 한다.

```
cd ~/Downloads && unzip -q supervisor-*.zip -d supervisor && cd supervisor && ls -l install.sh
```

**이렇게 나오면 성공**: 줄이 `-rwxr-xr-x` 로 시작한다.

---

## 3. 설치 명령

터미널에서 `<설치 폴더>` 로 들어가 한 줄을 친다.

**Windows (PowerShell)**

```
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

**Mac / Linux**

```
./install.sh
```

중간에 **"훅을 걸까? [y/N]"** 를 물으면 `y` 를 치고 Enter. 1~2분 걸린다(마지막 단계가 자체 점검이다).

**이렇게 나오면 성공** — 끝부분이 이렇다(숫자는 판마다 다르다):

```
[4/4] 자체 점검
        suite-floor: 27 파일 / 674 테스트 … — 하한 27 / 674 통과
      통과. 자식 프로세스를 띄우고 끊는 경로까지 확인됐다.

끝났다.
```

`하한 미달` 이나 `테스트가 실패했다` 가 나오면 **쓰지 말 것.** 그 위 30줄을 남겨 둔다.

| 옵션 | 뜻 |
|---|---|
| `--yes` / `-Yes` | 묻지 않고 전부 승인 |
| `--no-hooks` / `-NoHooks` | 훅을 걸지 않는다 |
| `--skip-test` / `-SkipTest` | 자체 점검을 건너뛴다 (권하지 않는다) |

---

## 4. 설치가 하는 일 — 무엇을 바꾸나

| 단계 | 하는 일 | 바뀌는 파일 |
|---|---|---|
| 1 | Node 가 22 이상인지 본다 | 없음 |
| 2 | 설정용 환경 변수 파일을 만든다 | `<설치 폴더>/.env` 를 **새로 만든다** (`.env.example` 복사). 이미 있으면 건드리지 않는다 |
| 3 | **Claude Code 에 훅을 건다** | **`~/.claude/settings.json` 을 바꾼다.** 항목 3개를 더한다(아래). 바꾸기 전에 같은 폴더에 `settings.json.bak-<날짜시각>` 으로 **백업**을 남긴다. 다른 설정과 남이 건 훅은 그대로 둔다 |
| 4 | 자체 점검 — 테스트를 돌린다 | 없음 (임시 폴더만 잠깐 쓴다) |

`~` 는 사용자 폴더다. Windows 는 `C:\Users\<이름>`, Mac 은 `/Users/<이름>`.

더하는 훅 3개: `PreToolUse`, `PostToolUse`, `PermissionDenied`. 예전 판이 건 `Notification`·`StopFailure`·`PreCompact`
는 설치를 다시 돌리면 이 설치가 건 것만 걷어낸다(무엇을 걷을지 먼저 보여준다). 훅 배선이 실패하면 설치도 실패로 끝난다. 모두 `node "<설치 폴더>/hooks/hook.mjs"` 를 부른다. 훅은 **Claude Code 를 쓸 때마다**
돈다 — supervisor 를 안 켜도, Claude Code 를 직접 쓸 때도 위험 명령을 막는다.

설치 뒤 쓰면서 생기는 파일:

| 파일 | 언제 |
|---|---|
| `~/.claude/ko-log/events.jsonl` | 훅이 볼 때마다 한 줄 (기록용) |
| `<작업 폴더>/logs/supervisor.jsonl` | supervisor 를 돌릴 때 ([사용설명서](guide-usage.md#기록-파일)) |

---

## 5. 잘 됐는지 확인

**1) 훅이 6개 걸렸나**

Windows (PowerShell):

```
(Select-String -Path "$HOME\.claude\settings.json" -Pattern 'hooks/hook.mjs').Count
```

Mac:

```
grep -c 'hooks/hook.mjs' ~/.claude/settings.json
```

**이렇게 나오면 성공**: `6`

**2) 테스트를 다시 돌려 보기** (`<설치 폴더>` 에서)

```
npm test
```

**이렇게 나오면 성공**: 마지막 줄이 `suite-floor: … 하한 … 통과`. Windows 는 `(그중 건너뜀 4)` 가 붙는 게
정상이다(Mac·Linux 전용 테스트 4개).

---

## 6. 지우는 법

**1) 훅부터 걷는다** — `<설치 폴더>` 에서:

```
node tools/install-hooks.mjs --remove
```

**이렇게 나오면 성공**: `걷어냈다: PreToolUse, PostToolUse, PermissionDenied` 와 `백업: …settings.json.bak-…` 두 줄.
**이 설치가 건 훅만** 걷고 다른 설정은 그대로 둔다. 확인은 5-1 의 명령 — 이번엔 `0` 이 나와야 한다.

**2) 폴더를 지운다** — `<설치 폴더>` 를 통째로 지운다.

남는 것(원하면 직접 지운다): `~/.claude/settings.json.bak-*` 백업들, `~/.claude/ko-log/`.

> **훅을 걷기 전에 폴더부터 지우면**, Claude Code 가 명령마다 없는 파일을 부르게 된다. 순서를 지킨다.
> 이미 그랬다면 폴더를 다시 풀고 1) 을 한 다음 지운다. 또는 백업 파일 중 설치 전 것을
> `settings.json` 으로 되돌린다.

---

## 확인된 것과 안 된 것

| | 상태 |
|---|---|
| Windows 11 · Node 24 설치·자체 점검·훅 | **확인됨** |
| Linux (WSL Ubuntu) · Node 22 설치·두 번 설치·`--remove`·훅 차단 | **확인됨** |
| 링크(바로가기 폴더) 경로에서 설치 | **확인됨** (Windows junction, Linux 심볼릭 링크) |
| **Mac** | **미확인** |
| Node 21 이하 | 지원하지 않는다 |
