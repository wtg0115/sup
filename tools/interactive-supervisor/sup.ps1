# 관리 명령만: sup off|quit|switch|status|away|markers|captures
# 시작은 sup-claude 또는 sup-codex.
param(
  [Parameter(Position = 0)][string]$Command,
  [Parameter(Position = 1)][string]$Value,
  [string]$Project = (Get-Location).Path,
  [string]$Prompt,
  [string]$PromptFile,
  [string]$TaskFile,
  [Nullable[double]]$Threshold = $null,
  [Nullable[double]]$Warn = $null,
  [string]$Run,
  [string]$Base,
  [string]$Origin,
  [string]$Device,
  [switch]$Manual,
  [switch]$Demo,
  [switch]$NoOverlay,
  [switch]$Force,
  [switch]$Help,
  [switch]$AllowUnverified
)
$ErrorActionPreference = 'Stop'
$cli = Join-Path $PSScriptRoot 'cli.mjs'
if ($Command -eq 'remote') {
  if ($Value -notin @('on', 'off', 'status', 'pair', 'devices', 'remove')) { throw 'sup remote on|off|status|pair|devices|remove -Device ID' }
  $arguments = @($cli, 'remote', '--action', $Value)
  if ($Origin) { $arguments += @('--origin', $Origin) }
  if ($Device) { $arguments += @('--device', $Device) }
  if ($Run) { $arguments += @('--run', $Run) }
  & node @arguments
  exit $LASTEXITCODE
}
if ($Command -eq 'away') {
  if ($Value -notin @('on', 'off')) { throw 'sup away on 또는 sup away off' }
  $arguments = @($cli, 'away', '--state', $Value)
  if ($Run) { $arguments += @('--run', $Run) }
  & node @arguments
  exit $LASTEXITCODE
}
if ($Command -eq 'markers') {
  $arguments = @($cli, 'markers')
  if ($Value) { if ($Value -notin @('claude', 'codex')) { throw 'sup markers claude 또는 sup markers codex' }; $arguments += @('--cli', $Value) }
  if ($Base) { if (-not $Value) { throw '-Base 는 sup markers codex -Base EXE 처럼 CLI 와 같이 줘.' }; $arguments += @('--base', $Base) }
  & node @arguments
  exit $LASTEXITCODE
}
if ($Value) { throw ('알 수 없는 인자: ' + $Value) }
if ($Command -in @('off', 'quit', 'switch', 'status', 'captures')) {
  $arguments = @($cli, $Command)
  if ($Run) { $arguments += @('--run', $Run) }
  if ($Force) { if ($Command -ne 'quit') { throw '-Force 는 sup quit 에만 써.' }; $arguments += '--force' }
  & node @arguments
  exit $LASTEXITCODE
}
# 11-11 003813: `sup quit.` started a run with "quit." as its first instruction. A one-word instruction that is one of sup's
# commands but for case and punctuation around it is a typo: nothing starts. sup-claude/-codex -Prompt sends it deliberately.
$subcommands = @('off', 'quit', 'switch', 'status', 'captures', 'away', 'markers', 'remote')
if ($Command) {
  $word = ($Command.Trim() -replace '^[\p{P}\p{S}]+', '') -replace '[\p{P}\p{S}]+$', ''
  if ($word -notmatch '\s' -and $subcommands -contains $word.ToLowerInvariant()) {
    throw ("'" + $Command + "' 는 sup " + $word.ToLowerInvariant() + " 을(를) 뜻한 것 같아 시작하지 않았어. 그 명령이면 sup " + $word.ToLowerInvariant() + ", 첫 지시로 보내려면 sup-claude -Prompt '" + $Command + "'")
  }
}
Write-Output '시작: sup-claude [할 일] 또는 sup-codex [할 일] · 도움말: sup-claude -Help / sup-codex -Help'
exit 0
