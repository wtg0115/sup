# install.ps1 — Windows 설치. 설치 → 설정 한 줄 → 실행, 세 단계로 끝낸다.
#
#   .\install.ps1              물어보면서 설치
#   .\install.ps1 -Yes         전부 승인 (비대화형)
#   .\install.ps1 -NoHooks     훅 배선을 건너뛴다
#   .\install.ps1 -SkipTest    자체 점검을 건너뛴다 (권하지 않는다)
#
# 실행:
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
#
# 의존성은 없다. Node 하나만 있으면 된다 — npm 도 안 쓴다.
# Windows PowerShell 5.1 에서 돈다. && 나 ?? 같은 7.x 문법을 쓰지 않는다.

[CmdletBinding()]
param(
    [switch]$Yes,
    [switch]$NoHooks,
    [switch]$SkipTest
)

$ErrorActionPreference = 'Stop'
$MinMajor = 22

Set-Location -Path $PSScriptRoot
$Root = (Get-Location).Path

function Say([string]$Text) { Write-Host $Text }

function Fail([string]$Text) {
    Write-Host ''
    Write-Host $Text -ForegroundColor Red
    exit 1
}

# node 를 부르고 {Code, Lines} 를 돌려준다. 출력은 cmd 가 파일로 받아 UTF-8 로 읽는다.
# PowerShell 안에서 네이티브 stderr 를 받으면(바깥에서 이 스크립트 출력을 리다이렉트한 경우 포함)
# 5.1 이 ErrorRecord 로 감싸고 ErrorActionPreference = Stop 때문에 Fail 문구 없이 스크립트가 끝난다.
# 파이프로 받으면 한글이 콘솔 코드페이지로 깨진다. 그래서 자체 점검과 같은 파일 경유다.
function Invoke-Node([string]$NodeArgs) {
    $out = Join-Path $env:TEMP "supervisor-install-$PID-$([guid]::NewGuid().ToString('N').Substring(0,8)).txt"
    & cmd /c "node $NodeArgs > `"$out`" 2>&1"
    $code = $LASTEXITCODE
    $lines = @()
    if (Test-Path $out) {
        $lines = @(Get-Content $out -Encoding UTF8)
        Remove-Item $out -ErrorAction SilentlyContinue
    }
    return @{ Code = $code; Lines = $lines }
}

function Ask([string]$Question) {
    if ($Yes) { return $true }
    # 비대화형이면 묻지 않는다. Read-Host 가 EOF 에서 죽는다.
    if ([Console]::IsInputRedirected) {
        Say '  (비대화형이라 건너뛴다. 하려면 -Yes)'
        return $false
    }
    $reply = Read-Host "$Question [y/N]"
    return ($reply -match '^(y|yes)$')
}

# ---- 1. Node ----------------------------------------------------------------

Say '[1/4] Node 확인'

$node = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $node) {
    Fail @"
Node 를 찾을 수 없다.
  이 프로그램은 Node $MinMajor 이상이 필요하고, 그것 말고는 아무것도 안 쓴다.
  https://nodejs.org 에서 받은 뒤 새 터미널을 열고 다시 실행할 것.

  설치 직후에는 이미 열려 있던 터미널에 PATH 가 반영되지 않는다.
"@
}

$nodeVersion = (& node -p 'process.versions.node')
if ([string]::IsNullOrWhiteSpace($nodeVersion)) {
    Fail 'node 는 있는데 버전을 못 읽었다. 설치가 온전한지 확인할 것.'
}

$major = [int]($nodeVersion -split '\.')[0]
if ($major -lt $MinMajor) {
    Fail @"
Node 버전이 낮다.
  지금:   v$nodeVersion
  필요:   v$MinMajor.0.0 이상

  이 아래 판에서는 돌려 본 적이 없다. 확인한 것은 22(Linux)와 24(Windows)다.
  21 은 지원이 끝난 판이라 거기서 따로 확인하지 않는다. 코드가 쓰는 기능 중 가장 늦게
  들어온 것(테스트 러너의 글롭 인자, 실험 딱지를 뗀 전역 fetch)은 21 이다.
  Node 를 올린 뒤 다시 실행할 것.
"@
}

Say "      v$nodeVersion — 됐다"

# ---- 2. .env ----------------------------------------------------------------

Say '[2/4] 환경변수 파일'

if (Test-Path '.env') {
    Say '      .env 가 이미 있다. 건드리지 않는다.'
} else {
    if (-not (Test-Path '.env.example')) {
        Fail '.env.example 이 없다. 받은 파일이 온전한지 확인할 것.'
    }
    Copy-Item '.env.example' '.env'
    Say '      .env.example 을 .env 로 복사했다.'
}

# 옛 이름(BANDI_·KOEX_, 09-28 에 SUPERVISOR_ 로 바꿨다)이 환경이나 .env 에 있으면 멈춘다.
# 옛 이름은 아무도 안 읽어서, 그대로 두면 설정·로그 위치가 말없이 기본값으로 돌아간다.
$envCheck = Invoke-Node 'supervisor/env-names.mjs .env'
if ($envCheck.Code -ne 0) {
    $envCheck.Lines | ForEach-Object { Say "      $_" }
    Fail '위 이름을 고친 뒤 다시 실행할 것. 새 이름 목록은 .env.example 에 있다.'
}

# 주석이 아니면서 KEY= 로 끝나는 줄이 아직 안 채운 것이다.
$missing = @(Get-Content '.env' | Where-Object { $_ -match '^[A-Za-z_][A-Za-z0-9_]*=$' } |
    ForEach-Object { ($_ -split '=')[0] })

if ($missing.Count -gt 0) {
    Say ''
    Say '      아직 채워야 할 것:'
    foreach ($key in $missing) { Say "        $key" }
    Say ''
    Say "      $Root\.env 를 열어 값을 넣을 것."
    Say ''
    Say "      빈 값(KEY=)으로 두면 '없음' 이 아니라 빈 문자열로 읽히는 자리가 있다."
    Say '      안 쓸 항목은 값을 넣지 말고 앞에 # 를 붙여 주석으로 둘 것.'
} else {
    Say '      채워야 할 필수 항목은 없다.'
}

# ---- 3. 훅 -------------------------------------------------------------------

Say '[3/4] 훅 배선'

if ($NoHooks) {
    Say '      건너뛴다 (-NoHooks).'
} else {
    Say '      위험한 셸 명령을 자식이 실행하기 전에 막는 층이다.'
    Say '      사용자 설정 파일에 항목을 더한다. 무엇이 바뀔지 먼저 보여준다:'
    Say ''
    # --check 의 종료 코드도 본다. 전에는 확인이 실패해도(설정 파일을 못 읽는 등) 그대로 물었다(09-28 외부 감사 N10).
    $hookCheck = Invoke-Node 'tools/install-hooks.mjs --check'
    $hookCheck.Lines | ForEach-Object { Say "        $_" }
    if ($hookCheck.Code -ne 0) {
        Fail "훅 배선을 확인하지 못했다. 위 메시지를 볼 것 — 설정 파일은 건드리지 않았다.`n  훅 없이 설치하려면 -NoHooks."
    }
    Say ''
    Say '      기존 파일은 덮어쓰지 않는다. 읽어서 병합하고, 쓰기 전에 백업한다.'
    Say '      남이 걸어둔 훅과 다른 설정은 그대로 둔다.'
    if (Ask '      훅을 걸까?') {
        $hookRun = Invoke-Node 'tools/install-hooks.mjs'
        $hookRun.Lines | ForEach-Object { Say "        $_" }
        if ($hookRun.Code -ne 0) { Fail '훅 배선에 실패했다. 위 메시지를 볼 것.' }
    } else {
        Say '      건너뛴다. 나중에 하려면:  node tools/install-hooks.mjs'
    }
}

# ---- 4. 자체 점검 -------------------------------------------------------------

Say '[4/4] 자체 점검'

if ($SkipTest) {
    Say '      건너뛴다 (-SkipTest). 나중에:  npm test'
} else {
    Say '      테스트를 돌린다. 1 분쯤 걸린다.'
    $log = Join-Path $env:TEMP "supervisor-install-test-$PID.txt"
    # npm 없이 부르되 러너를 직접 부르지 않고 하한 가드를 거친다. 직접 부르면 test/ 가
    # 통째로 빠져도 "0개 통과"로 초록불이다(09-25, install.sh 와 같은 이유).
    # 리다이렉트는 cmd 가 한다. PowerShell 안에서 *> 로 받으면 5.1 이 네이티브 명령의
    # stderr 를 ErrorRecord 로 감싸고, 위의 ErrorActionPreference = Stop 때문에 거기서
    # 스크립트가 끝난다. suite-floor 는 판정 줄을 stderr 로 쓰므로 통과해도 끝났다(09-25 실측).
    & cmd /c "node tools/suite-floor.mjs > `"$log`" 2>&1"
    $testExit = $LASTEXITCODE

    if ($testExit -eq 0) {
        # 요약 줄만 추린다. 앞머리 기호가 멀티바이트라 한 글자로 세면 안 맞는다.
        # 파일은 node 가 쓴 UTF-8 그대로다. 5.1 의 기본 읽기(ANSI)로는 한글이 깨진다.
        Get-Content $log -Encoding UTF8 | Select-String -Pattern '(tests|pass|fail|todo) \d+$|^suite-floor:' |
            ForEach-Object { Say "        $_" }
        Remove-Item $log -ErrorAction SilentlyContinue
        Say '      통과. 자식 프로세스를 띄우고 끊는 경로까지 확인됐다.'
    } else {
        Get-Content $log -Encoding UTF8 -Tail 30 | ForEach-Object { Write-Host $_ }
        Remove-Item $log -ErrorAction SilentlyContinue
        Fail @'
  테스트가 실패했다. 위 출력이 어디서 깨졌는지 보여준다.
  이 상태로는 쓰지 말 것 — 설치가 온전하지 않다.
'@
    }
}

# ---- 끝 ----------------------------------------------------------------------

Say ''
Say '끝났다.'
Say ''
Say "  1. $Root\.env 를 채운다"
Say '  2. config\backends.json 에 쓸 백엔드를 적는다'
Say '  3. node --env-file=.env supervisor/index.mjs run "<프롬프트>"'
Say ''
Say '자세한 건 README.md 를 볼 것.'
