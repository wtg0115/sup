<div align="center">

# supervisor

**Claude Code 와 Codex 를 한 터미널에서 이어 쓰게 해 주는 감독 도구** · 명령은 `sup`

사용량 한도에 닿기 직전, 지금 턴을 끝내고 인계 문서를 만들어 다른 CLI 로 넘깁니다.
한도가 풀리면 원래 CLI 로 돌아옵니다. 작업은 같은 터미널에서 계속됩니다.

![Node.js 22+](https://img.shields.io/badge/node-%E2%89%A522-339933?logo=nodedotjs&logoColor=white)
![dependencies 0](https://img.shields.io/badge/dependencies-0-blue)
![Windows](https://img.shields.io/badge/Windows-%EC%8B%A4%EB%AC%BC%20%ED%99%95%EC%9D%B8-0078D4?logo=windows&logoColor=white)
![license MIT](https://img.shields.io/badge/license-MIT-green)
![macOS / Linux](https://img.shields.io/badge/macOS%20%2F%20Linux-%EC%9E%90%EB%8F%99%20%EC%8B%9C%ED%97%98%EA%B9%8C%EC%A7%80-lightgrey?logo=apple)

[빠른 시작](#빠른-시작) · [어떻게 동작하나](#어떻게-동작하나) · [명령](#명령) · [안전장치](#안전장치) · [FAQ](#faq)

</div>

---

## 왜 만들었나

구독제 AI 코딩 CLI 는 5시간·주간 사용량 창이 차면 그 자리에서 멈춥니다. 다른 도구로 옮기려면 **하던 얘기를 처음부터 다시 해야** 합니다.
API 키로 종량제를 쓰면 이 문제가 없지만, 해외 결제 수단이 없으면 API 키를 만들 수 없습니다.

sup 은 **구독으로 쓰는 CLI 두 개를 번갈아 쓰게** 해서 이 문제를 풉니다. API 키를 만들지도, 읽지도 않습니다.

## 특징

- **같은 터미널** — 평소 쓰던 Claude Code·Codex 화면 그대로입니다. sup 은 그 아래에서 화면과 사용량만 지켜봅니다.
- **한도 전 자동 전환** — 기본 기준은 5시간 창 95%, 주간 98%. 그 전에 92%·96% 에서 CLI 에게 "지금 단계만 끝내라"고 먼저 알립니다.
- **인계 문서** — 넘길 때 지금까지의 대화를 규칙으로 추린 문서를 만들어 다음 CLI 에게 줍니다.
- **돌아가기** — 처음 CLI 의 창이 풀리면 다시 그쪽으로 넘어갑니다.
- **오버레이 (Windows)** — 두 CLI 의 사용량 막대, 자동 전환 상태, 끄기·종료 버튼. `Ctrl+Alt+S` 로 사이드바.
- **폰 원격 (선택, 기본 꺼짐)** — 자리를 비운 동안 폰에서 승인·거절·입력. Tailscale 사설망과 패스키로만 열립니다.

## 빠른 시작

### 준비물

| | |
|---|---|
| Node.js | 22 이상 |
| AI CLI | [Claude Code](https://docs.anthropic.com/en/docs/claude-code) 와 [Codex CLI](https://github.com/openai/codex) 중 하나 이상, npm 으로 설치하고 로그인 |
| Windows 10·11 (x64) | 추가 설치 없음 (내장 .NET Framework 4 로 처음 실행 때 빌드) |
| macOS·Linux | C 컴파일러 `cc` (macOS 는 `xcode-select --install`) |

작업할 폴더는 git 저장소여야 합니다 (`git init` 한 번이면 됩니다).

### 설치

압축을 푼 폴더에서 **한 번만** 실행합니다. sup 명령 폴더를 사용자 PATH 에 넣습니다(묻고 넣습니다).

```powershell
# Windows (PowerShell)
Get-ChildItem . -Recurse | Unblock-File          # 인터넷에서 받은 파일 표시 해제
.\tools\interactive-supervisor\Install-Command.ps1
```

```sh
# macOS · Linux
sh tools/interactive-supervisor/Install-Command.sh
```

**새 터미널을 열어야** 명령이 보입니다.

> 설치를 코딩 AI 에게 맡기려면 [이 프롬프트](docs/install-with-ai.md)를 붙여 넣으세요.

### 써 보기

CLI 없이 동작만 먼저 보려면 데모로 켭니다. 가짜 CLI 가 뜨고 `/exit` 로 끝납니다.

```sh
cd 작업할-git-폴더
sup-claude "테스트" -Demo -Manual
```

진짜로 쓸 때:

```sh
sup-claude "로그인 페이지 테스트 고쳐 줘"    # Claude 먼저 → 한도 전에 Codex
sup-codex  "로그인 페이지 테스트 고쳐 줘"    # Codex 먼저 → 한도 전에 Claude
```

## 어떻게 동작하나

```
 ┌──────────── 같은 터미널 ────────────┐
 │  Claude Code   ──(한도 95%)──▶  Codex │
 │      ▲                           │    │
 │      └──── (Claude 창이 풀림) ────┘    │
 └───────────────────────────────────────┘
        ▲ 화면·사용량·훅 신호만 읽음
     sup (중계기 + 판정 + 오버레이)
```

1. 사용량이 경고선(92%)에 닿으면 CLI 에게 "지금 단계만 끝내고 턴을 마쳐"라고 알립니다.
2. 턴이 정상으로 끝나고, 화면이 3초 조용하고, 백그라운드 작업이 없을 때만 `/exit` 를 보냅니다.
3. CLI 가 정상 종료(코드 0)한 것을 확인한 뒤 인계 문서를 만들고 다음 CLI 를 같은 터미널에 엽니다.
4. 다음 CLI 는 인계 문서를 읽고 이어서 작업합니다.

## 명령

| 명령 | 하는 일 |
|---|---|
| `sup-claude [할 일]` | Claude 먼저 시작 |
| `sup-codex [할 일]` | Codex 먼저 시작 |
| `sup status` | 켜져 있는 실행 보기 |
| `sup switch` | 지금 응답이 끝나고 조용해지면 다음 CLI 로 넘기기 (직접 전환) |
| `sup off` | 자동 전환·오버레이만 끄기 (CLI 는 그대로) |
| `sup quit` | 응답이 끝나고 조용해지면 CLI 까지 종료. 한 번 더 치면 바로 |
| `sup markers` | CLI 가 업데이트됐을 때 화면 표지가 바뀌었는지 확인 |
| `sup away on\|off` | 자리 비움 (폰 원격용) |

`status`·`switch`·`off`·`quit` 은 CLI 가 터미널을 쓰고 있으니 **다른 터미널**에서, 그 작업 폴더로 가서 칩니다.

<details>
<summary>시작 옵션</summary>

| 옵션 | 뜻 |
|---|---|
| `-Demo` | 가짜 CLI 로 화면·전환만 보기 |
| `-Manual` | 자동 전환 없이 |
| `-NoOverlay` | 오버레이 없이 |
| `-TaskFile FILE` | 다음 CLI 에게 넘길 현재 작업 설명 |
| `-PromptFile FILE` | 첫 지시를 파일로 |
| `-Project DIR` | 작업 폴더 지정 |
| `-Threshold N` | 시험용 기준값(%) — 실제와 다른 건 이 값뿐 |
| `-AllowUnverified` | 확인 안 된 CLI 판에서도 이번 실행만 전환 허용 (Windows 만. macOS·Linux 는 화면 실물 확인 전이라 이 옵션으로도 자동 전환이 켜지지 않습니다) |

</details>

## 안전장치

sup 은 사람이 안 보는 동안에도 돌기 때문에 **모르면 멈추는 쪽**으로 만들었습니다.

- **강제 종료하지 않습니다.** `/exit` 만 보내고, 정상 종료를 확인하지 못하면 다음 CLI 를 띄우지 않습니다.
- **입력 중이면 안 넘깁니다.** 키보드를 치면 그 턴의 자동 전환이 꺼집니다. 마우스는 괜찮습니다.
- **선택 창에 대신 답하지 않습니다.** 폴더 신뢰·권한 창은 사람이 고릅니다.
- **CLI 가 업데이트되면 안전 모드.** 화면 표지가 확인한 판과 다르면 자동 전환과 폰 입력을 끄고 시작합니다.
- **인계 문서에서 키·비밀번호 모양은 가립니다.** `sk-…`·`ghp_…` 같은 키, 개인 키 블록, `password=…` 꼴을 `[가림]` 으로 바꿔 넘깁니다. 모양으로만 찾으니 비밀값은 처음부터 대화에 적지 마세요.
- **API 키를 쓰지 않습니다.** `ANTHROPIC_API_KEY` 를 세우면 구독이 아니라 종량제가 되니 세우지 마세요.

## 지원 현황

| | 상태 |
|---|---|
| Windows 10·11 | 실물로 확인 — 양방향 전환, 돌아가기, 폰 원격 |
| macOS · Linux | 직접 전환(`sup switch`)까지 실물 확인(macOS). 사용량에 따른 자동 전환은 화면 실물 확인 전이라 꺼져 있습니다 |
| 확인한 CLI 판 | Claude Code 2.1.281, Codex 0.167.0 (다른 판은 표지 검사 후 안전 모드) |

## FAQ

<details>
<summary><b>둘 다 구독해야 하나요?</b></summary>

전환하려면 둘 다 필요합니다. 하나만 있으면 `-Manual` 로 사용량 막대와 안전한 종료만 쓸 수 있습니다.
</details>

<details>
<summary><b>스크립트 실행이 막혀요 (Windows)</b></summary>

받은 zip 의 파일에는 "인터넷에서 받음" 표시가 붙어 있습니다. 압축 푼 폴더에서 `Get-ChildItem . -Recurse | Unblock-File` 을 한 번 실행하세요.
실행 정책 자체를 우회하지는 마세요.
</details>

<details>
<summary><b>전환이 안 일어나요</b></summary>

오버레이 맨 위 줄이 이유를 말합니다. 흔한 이유: 그 턴에 키보드를 쳤음, CLI 가 선택 창을 띄워 둠, 백그라운드 작업이 아직 돎, 확인 안 된 CLI 판(안전 모드).
</details>

<details>
<summary><b>되돌리기(삭제)는요?</b></summary>

`Install-Command.ps1 -Uninstall` (Windows) 로 PATH 를 되돌리고 폴더를 지우면 끝입니다. `~/.claude`·`~/.codex` 설정은 건드리지 않습니다.
</details>

## 더 읽을 것

- [sup 상세 설명서](tools/interactive-supervisor/README.md) — 기준값, 오버레이, 상태 파일, 폰 원격 전체 절차
- [폰 원격 설정 절차](docs/design/v0.4-remote.md)
- [AI 에게 설치 맡기기](docs/install-with-ai.md)
- [headless 판(v0.1) 설명](docs/v0.1/README-headless.md) — 먼저 만든, 지금은 얼려 둔 판

## 시험

```sh
npm test                     # 공통 (Node 표준 test runner, 하한 검사 포함)
npm run test:interactive     # sup (Windows 기준)
```

## 라이선스

[MIT](LICENSE). 쓰고 고치고 다시 나눠도 됩니다. 복사본에 LICENSE 를 남겨 주세요. 보증은 없습니다.
