# AI 에게 설치 맡기기

Claude Code·Codex 같은 코딩 AI 에게 아래 프롬프트를 그대로 붙여 넣으면 설치와 확인을 대신 해 줍니다.
`<sup 폴더>` 만 압축을 푼(또는 clone 한) 실제 경로로 바꾸세요. AI 가 PATH 를 바꾸기 전에 묻게 되어 있습니다.

```text
sup 을 이 컴퓨터에 설치하고 동작을 확인해 줘. sup 폴더는 <sup 폴더> 야.
설명서는 그 폴더의 README.md 와 tools/interactive-supervisor/README.md 에 있어. 먼저 README.md 를 읽어.

순서:
1. 환경 확인만 하고 결과를 보여 줘.
   - OS 와 CPU 종류
   - node --version (22 이상이어야 함)
   - git --version
   - claude --version, codex --version (없는 건 없다고만 적어. 설치하거나 로그인하지 마)
   - macOS·Linux 면 cc --version (없으면 macOS 는 xcode-select --install 이 필요하다고 알려 주고 멈춰)
2. Windows 면 <sup 폴더> 에서 Get-ChildItem . -Recurse | Unblock-File 을 실행해.
   실행 정책(ExecutionPolicy)은 바꾸거나 우회하지 마. 막히면 무엇이 막혔는지 보여 주고 멈춰.
3. <sup 폴더> 에서 npm test 를 돌리고 마지막 요약 줄을 보여 줘. 실패가 있으면 멈추고 실패 이름을 보여 줘.
4. 사용자 PATH 에 sup 명령 폴더를 넣는다. 실행 전에 바뀔 내용을 보여 주고 나한테 물어봐.
   - Windows: tools\interactive-supervisor\Install-Command.ps1
   - macOS·Linux: sh tools/interactive-supervisor/Install-Command.sh
5. 임시 폴더를 하나 만들어 git init 하고, 그 폴더에서 데모를 켜 봐:
   sup-claude "테스트" -Demo -Manual
   (PATH 가 새 터미널에서만 보이면 <sup 폴더> 안의 시작 스크립트를 직접 불러도 돼.)
   가짜 CLI 화면이 뜨면 /exit 로 끝내고, 떴는지 알려 줘.
6. 마지막에 한 일, 바꾼 것(PATH 한 항목), 되돌리는 방법을 정리해 줘.

지킬 것:
- ANTHROPIC_API_KEY 같은 API 키 환경변수를 만들거나 바꾸지 마. sup 은 구독 로그인만 쓴다.
- ~/.claude, ~/.codex 안의 설정 파일은 읽기만 하고 고치지 마.
- npm install, 전역 패키지 설치, sudo 는 하지 마. sup 은 의존성이 없다.
- <sup 폴더> 밖의 파일은 4·5단계에서 말한 것 말고는 건드리지 마.
```

설치가 끝나면 실제 사용은 [README 의 써 보기](../README.md#써-보기) 를 보세요.
