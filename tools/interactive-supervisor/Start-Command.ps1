param(
  [ValidateSet('claude', 'codex')][string]$Start,
  [Parameter(Position = 0)][string]$Task,
  [string]$Project = (Get-Location).Path,
  [string]$Prompt, [string]$PromptFile, [string]$TaskFile,
  [Nullable[double]]$Threshold = $null, [Nullable[double]]$Warn = $null,
  [Nullable[double]]$ReturnAt = $null,
  [switch]$Manual, [switch]$Demo, [switch]$NoOverlay, [switch]$AllowUnverified, [switch]$AutoReview, [switch]$Help
)
$ErrorActionPreference = 'Stop'
if ($Help) {
  Write-Output ('sup-' + $Start + ' [할 일] [-Project DIR] [-Prompt TEXT | -PromptFile FILE] [-TaskFile FILE]')
  Write-Output '  [-Threshold N] [-Warn N] [-ReturnAt 분] [-AllowUnverified] [-AutoReview] [-Manual] [-NoOverlay] [-Demo]'
  Write-Output '-AutoReview: 이번 실행의 Codex auto_review·Claude auto mode를 켬(기본 꺼짐)'
  Write-Output '-ReturnAt 분: 첫 사용량 전환으로 넘어간 뒤 N분, 첫 떠남에만 적용'
  Write-Output 'sup-claude: Claude 먼저 → Codex / sup-codex: Codex 먼저 → Claude'
  Write-Output '관리: sup off | quit [-Force] | status | away on|off | markers [claude|codex] [-Base EXE] | captures'
  exit 0
}
if ($Task) {
  $word = ($Task.Trim() -replace '^[\p{P}\p{S}]+', '') -replace '[\p{P}\p{S}]+$', ''
  if ($word -notmatch '\s' -and $word.ToLowerInvariant() -in @('off','quit','status','captures','away','markers')) {
    throw ("'" + $Task + "' 는 sup " + $word.ToLowerInvariant() + " 을(를) 뜻한 것 같아 시작하지 않았어. 첫 지시라면 -Prompt 로 줘.")
  }
}
if ($Task -and $Prompt) { throw '첫 지시는 한 번만 줘.' }
if ($Task) { $Prompt = $Task }
$options = @{ Start = $Start; Project = $Project; Manual = $Manual; Demo = $Demo; NoOverlay = $NoOverlay; AllowUnverified = $AllowUnverified; AutoReview = $AutoReview }
if ($Prompt) { $options.Prompt = $Prompt }
if ($PromptFile) { $options.InitialPromptFile = $PromptFile }
if ($TaskFile) { $options.TaskFile = $TaskFile }
if ($null -ne $Threshold) { $options.Threshold = $Threshold }
if ($null -ne $Warn) { $options.Warn = $Warn }
if ($null -ne $ReturnAt) { $options.ReturnAt = $ReturnAt }
& (Join-Path $PSScriptRoot 'Start-Interactive.ps1') @options
exit $LASTEXITCODE
