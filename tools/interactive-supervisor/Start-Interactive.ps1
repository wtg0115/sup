param(
  [ValidateSet('claude', 'codex')][string]$Start = 'claude',
  [string]$Project = (Get-Location).Path,
  [string]$Prompt,
  [switch]$Demo,
  [switch]$Manual,
  [string]$ClaudeExecutable,
  [string]$CodexExecutable,
  [string]$TaskFile,
  [Alias('AutoThreshold')][Nullable[double]]$Threshold = $null,
  [Nullable[double]]$Warn = $null,
  [Nullable[double]]$ReturnAt = $null,
  [string]$InitialPromptFile,
  [switch]$NoOverlay,
  [switch]$AllowUnverified,
  [switch]$AutoReview
)
# Default: automatic switching with the real thresholds from config\backends.json (each backend's interactive block, 11-04).
# -Threshold N is the test override, -Manual turns automatic switching off, -Demo runs mock CLIs.
# Everything is checked before the overlay opens; the overlay closes itself when this script ends.
$ErrorActionPreference = 'Stop'
function Find-NativeCli([string]$Name, [string[]]$RelativeCandidates) {
  $command = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $command) { return $null }
  if ([System.IO.Path]::GetExtension($command.Source) -eq '.exe') { return $command.Source }
  $parent = Split-Path -Parent $command.Source
  foreach ($candidate in $RelativeCandidates) {
    $path = Join-Path $parent $candidate
    if (Test-Path -LiteralPath $path) { return (Resolve-Path -LiteralPath $path).Path }
  }
  return $null
}
# A build named after its source hash: a changed source is rebuilt, and a running old copy never blocks the build.
function Build-Current([string]$Source, [string]$Script, [string]$Stem) {
  $hash = (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot $Source) -Algorithm SHA256).Hash.Substring(0, 12).ToLowerInvariant()
  $exe = Join-Path $runtime ('bin\' + $Stem + '-' + $hash + '.exe')
  if (-not (Test-Path -LiteralPath $exe)) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot $Script) -OutputName (Split-Path -Leaf $exe) | Out-Null
    if ($LASTEXITCODE -ne 0) { throw ($Stem + ' build failed.') }
  }
  return $exe
}
if (-not (Test-Path -LiteralPath $Project -PathType Container)) { throw ('작업 폴더가 없어: ' + $Project) }
$Project = (Resolve-Path -LiteralPath $Project).Path
foreach ($file in @($TaskFile, $InitialPromptFile)) {
  if ($file -and -not (Test-Path -LiteralPath $file -PathType Leaf)) { throw ('파일이 없어: ' + $file) }
}
if ($Prompt -and $InitialPromptFile) { throw '첫 지시는 글자나 파일 중 하나만 줘.' }
$runtime = Join-Path $PSScriptRoot 'runtime'
$sessions = Join-Path $runtime 'sessions'
New-Item -ItemType Directory -Path $sessions -Force | Out-Null
$cli = Join-Path $PSScriptRoot 'cli.mjs'
# Preset files are retired; preserved for three or more AIs.
<# Retired startup wiring (AI 셋 이상일 때 다시 연결):
$presets = Join-Path $runtime 'presets.json'
if (-not (Test-Path -LiteralPath $presets)) {
  & node $cli init --presets $presets
  if ($LASTEXITCODE -ne 0) { throw 'Preset initialization failed.' }
}
$common = @('--project', $Project, '--presets', $presets)
#>
if (-not $Demo) {
  if (-not $ClaudeExecutable) { $ClaudeExecutable = Find-NativeCli 'claude' @('node_modules\@anthropic-ai\claude-code\bin\claude.exe') }
  if (-not $CodexExecutable) { $CodexExecutable = Find-NativeCli 'codex' @('node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe') }
}
$common = @('--project', $Project, '--start', $Start)
if ($Demo) { $common += '--demo' }
else {
  if ($ClaudeExecutable) { $common += @('--claude', $ClaudeExecutable) }
  if ($CodexExecutable) { $common += @('--codex', $CodexExecutable) }
}
if ($TaskFile) { $common += @('--task', (Resolve-Path -LiteralPath $TaskFile).Path) }
if ($null -ne $Threshold) { $common += @('--auto-threshold', [string]$Threshold) }
elseif (-not $Manual -and -not $Demo) { $common += @('--thresholds', 'config') }
# -Warn N: the usage warning line for both windows, for tests (10-21). Without it the line comes from config\backends.json.
# It never decides the switch line: placed between the if and elseif above, -Warn alone made a manual run (10-25).
if ($null -ne $Warn) { $common += @('--warn-threshold', [string]$Warn) }
if ($null -ne $ReturnAt) { $common += @('--return-at', ([double]$ReturnAt).ToString([System.Globalization.CultureInfo]::InvariantCulture)) }
# -AllowUnverified: for one test run only. A new CLI version normally needs a matching saved fingerprint.
if ($AllowUnverified) { $common += '--allow-unverified' }
if ($AutoReview) { $common += '--auto-review' }
if ($Prompt) {
  $prompts = Join-Path $runtime 'prompts'
  New-Item -ItemType Directory -Path $prompts -Force | Out-Null
  $InitialPromptFile = Join-Path $prompts ((Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0,8) + '.txt')
  [System.IO.File]::WriteAllText($InitialPromptFile, $Prompt, (New-Object System.Text.UTF8Encoding($false)))
}
if ($InitialPromptFile) { $common += @('--initial-prompt', (Resolve-Path -LiteralPath $InitialPromptFile).Path) }
& node $cli preflight @common | Out-Null
if ($LASTEXITCODE -ne 0) { throw '시작 전 점검에서 멈췄어. 위 메시지를 확인해 줘.' }
$automatic = ($null -ne $Threshold) -or (-not $Manual -and -not $Demo)
if ($automatic) { $common += @('--pty-bridge', (Build-Current 'PtyConsole.cs' 'Build-Pty.ps1' 'SupervisorPty')) }
$run = Join-Path $sessions ((Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0,8))
if (-not $NoOverlay) {
  $overlay = Build-Current 'Overlay.cs' 'Build-Overlay.ps1' 'SupervisorOverlay'
  Start-Process -FilePath $overlay -ArgumentList @(('"' + $run + '"'), ('"' + (Join-Path $runtime 'overlay-layout.json') + '"'), [string]$PID) -WindowStyle Hidden | Out-Null
}
Write-Host ('Supervisor run: ' + $run)
& node $cli run --run $run @common
exit $LASTEXITCODE
